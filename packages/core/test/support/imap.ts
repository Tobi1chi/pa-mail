import type { Socket } from "node:net";
import { listen } from "./socket.ts";

export interface Item {
  uid: number;
  flags: Set<string>;
  raw: Buffer;
  date: Date;
  structure: string;
  parts: Record<string, Buffer>;
}
interface Box { validity: number; next: number; items: Item[]; special: string }
interface Connected { socket: Socket; path?: string; idle?: string }
interface Insert {
  uid?: number;
  raw?: Buffer;
  date?: Date;
  structure?: string;
  parts?: Record<string, Buffer>;
  flags?: string[];
}
const q = (s: string) => '"' + s.replace(/["\\]/g, "\\$&") + '"';
const atom = /"(?:[^"\\]|\\.)*"|[^\s()]+/g;
const tokens = (line: string) => (line.match(atom) ?? []).map(token => token.startsWith('"') ? token.slice(1, -1).replace(/\\(.)/g, "$1") : token);

function sep(raw: Buffer): [Buffer, Buffer] {
  const text = raw.toString("latin1");
  const match = /\r?\n\r?\n/.exec(text);
  return match ? [raw.subarray(0, match.index + match[0].length), raw.subarray(match.index + match[0].length)] : [raw, Buffer.alloc(0)];
}

function headers(raw: Buffer, names: string[]): Buffer {
  const lines = sep(raw)[0].toString("latin1").trimEnd().split(/\r?\n(?![ \t])/);
  return Buffer.from(lines.filter(line => names.includes(line.split(":")[0].toLowerCase())).join("\r\n") + "\r\n\r\n", "latin1");
}

function contains(raw: Buffer, key: string, expected: string): boolean {
  const value = headers(raw, [key.toLowerCase()]).toString("latin1").replace(/\r?\n[ \t]+/g, " ");
  return value.toLowerCase().includes(expected.toLowerCase());
}

function dateImap(date: Date): string {
  return date.toISOString().replace(/^(\d{4})-(\d\d)-(\d\d)T(\d\d:\d\d:\d\d).*$/, (_, year, month, day, time) =>
    `${day}-${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][Number(month) - 1]}-${year} ${time} +0000`);
}

function inRange(number: number, range: string, largest: number): boolean {
  return range.split(",").some(interval => {
    const [left, right = left] = interval.split(":").map(value => value === "*" ? largest : Number(value));
    return number >= Math.min(left, right) && number <= Math.max(left, right);
  });
}

export async function fakeImap(options: { idle?: boolean; uidplus?: boolean; id?: boolean; folders?: Record<string, string>; password?: string } = {}) {
  const mailboxes = new Map<string, Box>();
  const connected = new Set<Connected>();
  let auth: "ok" | "reject" | "temporary" | "frequent" = "ok";
  let appendDrop = 0;
  let appendReject = false;
  let fetchDrop: { uid: number; section?: string } | undefined;
  const refusals = new Map<string, { remaining: number; effect?: () => void }>();
  let appendRewrite: ((raw: Buffer) => Buffer) | undefined;
  let appended = 0;
  for (const [path, special] of Object.entries(options.folders ?? { INBOX: "", Drafts: "\\Drafts", Sent: "\\Sent", Trash: "\\Trash" }))
    mailboxes.set(path, { validity: 1, next: 1, items: [], special });
  const capabilities = ["IMAP4rev1", ...(options.uidplus === false ? [] : ["UIDPLUS"]), ...(options.idle === false ? [] : ["IDLE"]), ...(options.id ? ["ID"] : [])].join(" ");
  const boxAt = (path: string) => {
    const box = mailboxes.get(path);
    if (!box) throw new Error(`找不到测试文件夹 ${path}`);
    return box;
  };
  function add(path: string, fixture: Insert = {}, tell = true): Item {
    const box = boxAt(path);
    const uid = fixture.uid ?? box.next;
    box.next = Math.max(box.next, uid + 1);
    const raw = fixture.raw ?? message({ id: `m${uid}@example.test`, text: `正文 ${uid}` });
    const body = sep(raw)[1];
    const item = { uid, raw, date: fixture.date ?? new Date(), flags: new Set(fixture.flags),
      structure: fixture.structure ?? `("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "8BIT" ${body.length} 1 NIL NIL NIL NIL)`,
      parts: fixture.parts ?? { "1": body, TEXT: body } };
    box.items.push(item);
    box.items.sort((a, b) => a.uid - b.uid);
    if (tell) notify(path);
    return item;
  }
  function notify(path = "INBOX", count = 1) {
    for (const session of connected) {
      if (session.path !== path || !session.idle) continue;
      for (let i = 0; i < count; i++) session.socket.write(`* ${boxAt(path).items.length} EXISTS\r\n`);
    }
  }

  const tcp = await listen((socket, commands) => {
    const conn: Connected = { socket };
    connected.add(conn);
    socket.once("close", () => connected.delete(conn));
    socket.write("* OK fake IMAP ready\r\n");
    let buffer = Buffer.alloc(0);
    let pending: { tag: string; path: string; flags: string[]; length: number } | undefined;
    const line = (value: string) => { socket.write(value + "\r\n"); };
    const finishAppend = (item: NonNullable<typeof pending>, raw: Buffer) => {
      if (appendReject) { line(`${item.tag} NO [OVERQUOTA] test rejection`); return; }
      const saved = add(item.path, { raw: appendRewrite ? appendRewrite(raw) : raw, flags: item.flags });
      appended++;
      if (appendDrop > 0) { appendDrop--; socket.destroy(); return; }
      line(`${item.tag} OK${options.uidplus === false ? "" : ` [APPENDUID ${boxAt(item.path).validity} ${saved.uid}]`} appended`);
    };
    function command(input: string) {
      if (input === "DONE" && conn.idle) {
        commands.push("DONE");
        line(`${conn.idle} OK idle done`);
        conn.idle = undefined;
        return;
      }
      const parsed = /^(\S+) (UID )?(\S+)(?: (.*))?$/i.exec(input);
      if (!parsed) return;
      const [, tag, uidPrefix, command, params = ""] = parsed;
      const byUid = !!uidPrefix;
      const cmd = command.toUpperCase();
      commands.push(`${byUid ? "UID " : ""}${cmd}${params ? " " + (cmd === "LOGIN" || cmd === "AUTHENTICATE" ? "<凭据已省略>" : params) : ""}`);
      const words = tokens(params);
      const ok = (text = "done") => line(`${tag} OK ${text}`);
      const box = conn.path ? mailboxes.get(conn.path) : undefined;
      switch (cmd) {
        case "CAPABILITY": line(`* CAPABILITY ${capabilities}`); ok(); return;
        case "LOGIN":
          if (auth === "temporary") line(`${tag} NO [UNAVAILABLE] server temporarily unavailable`);
          else if (auth === "frequent") line(`${tag} NO [AUTHENTICATIONFAILED] login too frequent, try again later`);
          else if (auth === "reject" || (options.password && words[1] !== options.password)) line(`${tag} NO [AUTHENTICATIONFAILED] invalid credentials`);
          else ok();
          return;
        case "ID": line('* ID ("name" "pa-mail fake" "version" "1")'); ok(); return;
        case "NAMESPACE": line('* NAMESPACE (("" "/")) NIL NIL'); ok(); return;
        case "LIST":
        case "LSUB": {
          const pattern = words[1] ?? "*";
          if (!pattern) line(`* ${cmd} (\\Noselect) "/" ""`);
          else for (const [path, current] of mailboxes) {
            if (pattern === "*" || pattern === "%" || pattern.toUpperCase() === path.toUpperCase())
              line(`* ${cmd} (${current.special}) "/" ${q(path)}`);
          }
          ok(); return;
        }
        case "SELECT":
        case "EXAMINE": {
          const path = words[0].toUpperCase() === "INBOX" ? "INBOX" : words[0];
          const current = mailboxes.get(path);
          if (!current) { line(`${tag} NO no mailbox`); return; }
          conn.path = path;
          line("* FLAGS (\\Seen \\Deleted \\Draft)");
          line(`* ${current.items.length} EXISTS`);
          line("* 0 RECENT");
          line(`* OK [UIDVALIDITY ${current.validity}] uid validity`);
          line(`* OK [UIDNEXT ${current.next}] next uid`);
          line('* OK [PERMANENTFLAGS (\\Seen \\Deleted \\Draft \\*)] permitted');
          ok(`[READ-${cmd === "EXAMINE" ? "ONLY" : "WRITE"}] selected`);
          return;
        }
        case "STATUS": {
          const current = mailboxes.get(words[0]);
          if (!current) { line(`${tag} NO no mailbox`); return; }
          const fields: Record<string, number> = { UIDNEXT: current.next, UIDVALIDITY: current.validity, MESSAGES: current.items.length };
          line(`* STATUS ${q(words[0])} (${words.slice(1).map(key => `${key} ${fields[key] ?? 0}`).join(" ")})`); ok(); return;
        }
        case "IDLE": conn.idle = tag; line("+ idling"); return;
        case "NOOP": ok(); return;
        case "CLOSE":
        case "UNSELECT": conn.path = undefined; ok(); return;
        case "LOGOUT": line("* BYE goodbye"); ok(); socket.end(); return;
        case "APPEND": {
          const literal = /\{(\d+)(\+)?\}$/.exec(params);
          if (!literal || !mailboxes.has(words[0])) { line(`${tag} NO bad append`); return; }
          pending = { tag, path: words[0], flags: params.match(/\(([^)]*)\)/)?.[1].split(/\s+/) ?? [], length: Number(literal[1]) };
          if (!literal[2]) line("+ send literal");
          return;
        }
      }
      if (!box) { line(`${tag} BAD mailbox is not selected`); return; }
      const largest = byUid ? (box.items.at(-1)?.uid ?? 0) : box.items.length;
      const matches = (item: Item, i: number, range: string) => inRange(byUid ? item.uid : i + 1, range, largest);
      switch (cmd) {
        case "SEARCH": {
          let items = box.items.filter((item) => {
            for (let i = 0; i < words.length; i++) {
              const key = words[i].toUpperCase();
              if (key === "CHARSET") { i++; continue; }
              if (key === "UID" && !inRange(item.uid, words[++i], box.items.at(-1)?.uid ?? 0)) return false;
              if (key === "SINCE" && item.date.toISOString().slice(0, 10) < new Date(words[++i]).toISOString().slice(0, 10)) return false;
              if (key === "HEADER" && !contains(item.raw, words[++i], words[++i])) return false;
              if (key === "DELETED" && !item.flags.has("\\Deleted")) return false;
              if (key === "UNDELETED" && item.flags.has("\\Deleted")) return false;
            }
            return true;
          }).map(item => byUid ? item.uid : box.items.indexOf(item) + 1);
          items = items.reverse();
          line(`* SEARCH${items.length ? " " + items.join(" ") : ""}`); ok(); return;
        }
        case "STORE": {
          box.items.forEach((item, index) => {
            if (!matches(item, index, words[0])) return;
            for (const flag of words.slice(2)) item.flags.add(flag);
            if (!words[1].includes(".SILENT")) line(`* ${index + 1} FETCH (UID ${item.uid} FLAGS (${[...item.flags].join(" ")}))`);
          });
          ok(); return;
        }
        case "EXPUNGE": {
          for (let i = box.items.length - 1; i >= 0; i--) {
            if (box.items[i].flags.has("\\Deleted") && (!byUid || matches(box.items[i], i, words[0]))) {
              box.items.splice(i, 1);
              line(`* ${i + 1} EXPUNGE`);
            }
          }
          ok(); return;
        }
        case "FETCH": {
          const query = params.slice(words[0].length);
          for (const [i, item] of box.items.entries()) {
            if (!matches(item, i, words[0])) continue;
            const section = /BODY(?:\.PEEK)?\[([^\]]*)\](?:<(\d+)\.(\d+)>)?/i.exec(query);
            const refusal = refusals.get(`${item.uid}:${section?.[1] ?? "metadata"}`);
            if (refusal && refusal.remaining > 0) {
              refusal.remaining--;
              refusal.effect?.();
              line(`${tag} NO [UNAVAILABLE] test fetch refusal`);
              return;
            }
            if (fetchDrop?.uid === item.uid && (fetchDrop.section === undefined || fetchDrop.section === section?.[1])) {
              fetchDrop = undefined;
              socket.destroy();
              return;
            }
            const fields: string[] = [`UID ${item.uid}`];
            if (/\bFLAGS\b/i.test(query)) fields.push(`FLAGS (${[...item.flags].join(" ")})`);
            if (/\bINTERNALDATE\b/i.test(query)) fields.push(`INTERNALDATE "${dateImap(item.date)}"`);
            if (/RFC822\.SIZE/i.test(query)) fields.push(`RFC822.SIZE ${item.raw.length}`);
            if (/BODYSTRUCTURE/i.test(query)) fields.push(`BODYSTRUCTURE ${item.structure}`);
            if (section) {
              const [, key, rawStart, rawSize] = section;
              let content = key === "" ? item.raw : key.toUpperCase() === "HEADER" ? sep(item.raw)[0]
                : key.toUpperCase().startsWith("HEADER.FIELDS") ? headers(item.raw, tokens(key.toLowerCase()).slice(1))
                : item.parts[key] ?? item.parts[key.toUpperCase()];
              if (key && !query.includes("BODY.PEEK")) item.flags.add("\\Seen");
              if (content) {
                if (rawSize) content = content.subarray(Number(rawStart), Number(rawStart) + Number(rawSize));
                const keyString = `BODY[${key}]${rawSize ? `<${rawStart}>` : ""}`;
                socket.write(`* ${i + 1} FETCH (${fields.join(" ")} ${keyString} {${content.length}}\r\n`);
                socket.write(content);
                socket.write(")\r\n");
                continue;
              }
            }
            line(`* ${i + 1} FETCH (${fields.join(" ")})`);
          }
          ok(); return;
        }
        default: line(`${tag} BAD unsupported command ${cmd}`);
      }
    }
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (!socket.destroyed) {
        if (pending) {
          if (buffer.length < pending.length + 2) return;
          const raw = buffer.subarray(0, pending.length);
          buffer = buffer.subarray(pending.length + 2);
          const item = pending;
          pending = undefined;
          finishAppend(item, raw);
        } else {
          const end = buffer.indexOf("\r\n");
          if (end < 0) return;
          const input = buffer.subarray(0, end).toString();
          buffer = buffer.subarray(end + 2);
          command(input);
        }
      }
    });
  });
  return {
    ...tcp, add, notify, box: boxAt,
    setAuth(mode: typeof auth) { auth = mode; },
    rejectAppend(value = true) { appendReject = value; },
    dropAfterAppend(times = 1) { appendDrop = times; },
    dropOnFetch(uid: number, section?: string) { fetchDrop = { uid, section }; },
    refuseFetch(uid: number, section: string, remaining = 1, effect?: () => void) {
      refusals.set(`${uid}:${section}`, { remaining, effect });
    },
    rewriteAppend(fn: (raw: Buffer) => Buffer) { appendRewrite = fn; },
    get appendCount() { return appended; },
    remove(path: string, uid: number) { const box = boxAt(path); box.items = box.items.filter(item => item.uid !== uid); notify(path); },
    reset(path: string, validity: number) { const box = boxAt(path); box.validity = validity; box.next = 1; box.items = []; },
  };
}

export function message(input: {
  id?: string; from?: string; to?: string; cc?: string; subject?: string; text?: string | Buffer; date?: Date;
  headers?: string[]; encoding?: string; charset?: string;
} = {}): Buffer {
  const subject = input.subject ?? "Test mail";
  const encodedSubject = /[^\x00-\xff]/.test(subject) ? `=?UTF-8?B?${Buffer.from(subject).toString("base64")}?=` : subject;
  const head = [
    `From: ${input.from ?? "Writer <writer@example.test>"}`, `To: ${input.to ?? "pa@example.test"}`,
    ...(input.cc ? [`Cc: ${input.cc}`] : []),
    `Date: ${(input.date ?? new Date()).toUTCString()}`,
    `Subject: ${encodedSubject}`, ...(input.id ? [`Message-ID: <${input.id}>`] : []),
    `Content-Type: text/plain; charset=${input.charset ?? "utf-8"}`, `Content-Transfer-Encoding: ${input.encoding ?? "8bit"}`,
    ...(input.headers ?? []),
  ];
  const text = typeof input.text === "string" || input.text === undefined ? Buffer.from(input.text ?? "测试正文") : input.text;
  return Buffer.concat([Buffer.from(head.join("\r\n") + "\r\n\r\n", "latin1"), text]);
}
