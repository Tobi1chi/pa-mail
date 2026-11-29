import { createHash } from "node:crypto";
import type { SQLInputValue } from "node:sqlite";
import type { Account } from "./config.ts";
import { Store } from "./store.ts";
import type { ArchivedAttachment, ParsedMail } from "./mime.ts";
import type { Addr, ExternalEvent, MailView, OwnerNote, ReadQuery, ReadResult, SearchQuery, SearchResult } from "./types.ts";
import { MailError } from "./types.ts";

export const DAY = 86_400_000;
export const chars = (s: string, limit: number): string => [...s].slice(0, limit).join("");
export const clean = (s: string): string => s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/gu, " ").trim();
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
export const subjectKey = (subject: string): string => clean(subject.normalize("NFKC")).toLowerCase();
export const addrText = (a: Addr): string => a.name ? `${a.name} <${a.address}>` : a.address;

function excerpt(body: string, words: string[]): string {
  const text = clean(body);
  const lower = text.toLowerCase();
  const hit = words.map(word => lower.indexOf(word.toLowerCase())).filter(index => index >= 0).sort((a, b) => a - b)[0];
  if (hit === undefined || hit < 60) return chars(text, 200);
  const units = [...text];
  const start = Math.max(0, [...text.slice(0, hit)].length - 55);
  const length = units.length - start;
  return "…" + units.slice(start, start + (length > 199 ? 198 : 199)).join("") + (length > 199 ? "…" : "");
}

export interface Cursor {
  validity: string;
  last_uid: number;
  baseline: number;
  since: number;
  reset_cutoff: number | null;
  completed_at: number | null;
}
export interface FetchRetry {
  uid: number;
  attempts: number;
  header: Uint8Array | null;
  internal_date: string | null;
  size: number | null;
}
type MailRow = {
  id: number; thread: number; account: string; folder: "inbox" | "sent"; view: string; body: string;
  in_reply_to: string | null; refs: string; date: string; replied: number;
};
interface Location { path: string; validity: string; uid: number }

function recordId(id: string, prefix: "mail" | "thread"): number {
  const match = new RegExp(`^${prefix}:([1-9]\\d*)$`).exec(id);
  if (!match || !Number.isSafeInteger(Number(match[1]))) throw new MailError("邮件或线索编号格式有误。");
  return Number(match[1]);
}

export class Archive {
  readonly store: Store;
  constructor(store: Store) { this.store = store; }
  get db() { return this.store.db; }

  openCursor(account: Account, path: string, validity: string, next: number, now: number): Cursor {
    const old = this.db.prepare("SELECT * FROM cursors WHERE account=? AND path=?").get(account.id, path) as unknown as Cursor | undefined;
    if (old?.validity === validity) return old;
    const cutoff = old?.completed_at != null ? old.completed_at - 600_000 : old?.reset_cutoff ?? null;
    const cursor: Cursor = {
      validity, last_uid: 0, baseline: next, since: now - account.backfillDays * DAY,
      reset_cutoff: cutoff, completed_at: old?.completed_at ?? null,
    };
    this.store.transaction(() => {
      this.db.prepare(`INSERT OR REPLACE INTO cursors
        (account,path,validity,last_uid,baseline,since,reset_cutoff,completed_at) VALUES (?,?,?,?,?,?,?,?)`)
        .run(account.id, path, validity, 0, next, cursor.since, cutoff, cursor.completed_at);
      this.db.prepare(`INSERT OR IGNORE INTO inbox_seen SELECT mail_id FROM locations
        WHERE account=? AND path=? AND validity<>? AND folder='inbox'`).run(account.id, path, validity);
      this.db.prepare("DELETE FROM locations WHERE account=? AND path=? AND validity<>?").run(account.id, path, validity);
      this.db.prepare("DELETE FROM fetch_retries WHERE account=? AND path=? AND validity<>?").run(account.id, path, validity);
    });
    return cursor;
  }

  retries(account: string, path: string, validity: string): FetchRetry[] {
    return this.db.prepare("SELECT uid,attempts,header,internal_date,size FROM fetch_retries WHERE account=? AND path=? AND validity=?")
      .all(account, path, validity) as unknown as FetchRetry[];
  }

  deferFetch(account: string, path: string, validity: string, uid: number, previous: FetchRetry | undefined,
    header: Buffer | undefined, internalDate: string | undefined, size: number | undefined, advance: boolean): number {
    const attempts = Math.min(3, (previous?.attempts ?? 0) + 1);
    this.store.transaction(() => {
      this.db.prepare(`INSERT INTO fetch_retries VALUES (?,?,?,?,?,?,?,?)
        ON CONFLICT(account,path,validity,uid) DO UPDATE SET attempts=excluded.attempts,header=excluded.header,
        internal_date=excluded.internal_date,size=excluded.size`).run(account, path, validity, uid, attempts,
          header ?? previous?.header ?? null, internalDate ?? previous?.internal_date ?? null, size ?? previous?.size ?? null);
      if (advance) this.advance(account, path, uid);
    });
    return attempts;
  }

  resolveFetch(account: string, path: string, validity: string, uid: number): void {
    this.db.prepare("DELETE FROM fetch_retries WHERE account=? AND path=? AND validity=? AND uid=?").run(account, path, validity, uid);
    this.advance(account, path, uid);
  }

  private advance(account: string, path: string, uid: number): void {
    this.db.prepare("UPDATE cursors SET last_uid=max(last_uid,?) WHERE account=? AND path=?").run(uid, account, path);
  }

  isBackfilling(account: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM cursors c WHERE c.account=? AND
      (c.last_uid<c.baseline-1 OR EXISTS (SELECT 1 FROM fetch_retries r WHERE r.account=c.account AND r.path=c.path
        AND r.validity=c.validity AND r.uid<c.baseline)) LIMIT 1`).get(account);
  }

  finish(account: string, path: string, at: number, backfillEnd: number): void {
    this.db.prepare("UPDATE cursors SET completed_at=?,last_uid=max(last_uid,?) WHERE account=? AND path=?").run(at, backfillEnd, account, path);
  }

  thread(account: string, keys: string[], previous?: number): number {
    const find = this.db.prepare("SELECT thread FROM thread_keys WHERE account=? AND key=?");
    const threads = [...new Set([...(previous === undefined ? [] : [previous]), ...keys.flatMap(key => {
      const row = find.get(account, key);
      return row ? [Number(row.thread)] : [];
    })])].sort((a, b) => a - b);
    const thread = threads[0] ?? Number(this.db.prepare("INSERT INTO threads(account) VALUES(?)").run(account).lastInsertRowid);
    for (const merged of threads.slice(1)) {
      this.db.prepare("UPDATE mail SET thread=? WHERE account=? AND thread=?").run(thread, account, merged);
      this.db.prepare("UPDATE thread_keys SET thread=? WHERE account=? AND thread=?").run(thread, account, merged);
      this.db.prepare("UPDATE threads SET merged_into=? WHERE account=? AND (id=? OR merged_into=?)").run(thread, account, merged, merged);
    }
    const link = this.db.prepare("INSERT OR IGNORE INTO thread_keys(account,key,thread) VALUES (?,?,?)");
    for (const key of keys) link.run(account, key, thread);
    return thread;
  }

  archive(a: { account: Account; path: string; folder: "inbox" | "sent"; cursor: Cursor; uid: number; internalDate: string;
    parsed: ParsedMail; parseError?: string; owner?: OwnerNote; gmailThread?: string; now: number; }) {
    const { account, path, folder, cursor, uid, parsed: p } = a;
    this.store.transaction(() => {
      const from = p.from[0] ?? { address: "" };
      const signature = JSON.stringify([from.address.toLowerCase(), p.date, subjectKey(p.subject)]);
      const fingerprint = JSON.stringify([signature, p.bodySize]);
      const prior = p.messageId
        ? this.db.prepare("SELECT id,thread,folder FROM mail WHERE account=? AND message_id=? AND signature=? ORDER BY id LIMIT 1").get(account.id, p.messageId, signature)
        : cursor.reset_cutoff !== null && uid < cursor.baseline
          ? this.db.prepare(`SELECT id,thread,folder FROM mail WHERE account=? AND message_id IS NULL AND fingerprint=?
            AND NOT EXISTS (SELECT 1 FROM locations WHERE locations.mail_id=mail.id AND path=? AND validity=?)
            ORDER BY id LIMIT 1`).get(account.id, fingerprint, path, cursor.validity)
          : undefined;
      const keys = [...new Set([...p.references, p.inReplyTo, p.messageId].filter((x): x is string => !!x).map(x => `id:${x}`))];
      if (a.gmailThread) keys.push(`gmail:${a.gmailThread}`);
      const thread = this.thread(account.id, keys, prior ? Number(prior.thread) : undefined);
      let id = Number(prior?.id);
      if (!prior) {
        const view: Omit<MailView, "id" | "text"> = {
          account: account.id, folder, messageId: p.messageId, from, to: p.to, cc: p.cc, replyTo: p.replyTo,
          date: p.date, subject: p.subject, truncated: p.truncated, attachments: p.attachments, owner: a.owner, parseError: a.parseError,
        };
        const sender = p.from.map(addrText).join(" ");
        const recipient = [...p.to, ...p.cc].map(addrText).join(" ");
        id = Number(this.db.prepare(`INSERT INTO mail(account,folder,message_id,signature,fingerprint,thread,date,sender,recipient,subject,body,view,in_reply_to,refs)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(account.id, folder, p.messageId ?? null, signature, fingerprint, thread, p.date, sender, recipient,
            p.subject, p.text, JSON.stringify(view), p.inReplyTo ?? null, JSON.stringify(p.references)).lastInsertRowid);
        this.db.prepare("INSERT INTO mail_fts(rowid,subject,sender,recipient,body) VALUES (?,?,?,?,?)").run(id, p.subject, sender, recipient, p.text);
      }
      if (folder === "inbox") {
        const seen = prior && (prior.folder === "inbox" || this.db.prepare(`SELECT 1 FROM inbox_seen WHERE mail_id=?
          UNION ALL SELECT 1 FROM locations WHERE mail_id=? AND folder='inbox' LIMIT 1`).get(id, id));
        const live = uid >= cursor.baseline || (cursor.reset_cutoff !== null && Date.parse(a.internalDate) >= cursor.reset_cutoff);
        if (!seen && live) this.enqueue(account.id, this.newEvent(a, id, thread, signature), a.now);
        this.db.prepare("INSERT OR IGNORE INTO inbox_seen VALUES (?)").run(id);
      }
      this.db.prepare("INSERT OR IGNORE INTO locations VALUES (?,?,?,?,?,?)").run(account.id, path, cursor.validity, uid, id, folder);
      this.resolveFetch(account.id, path, cursor.validity, uid);
    });
  }

  newEvent(a: Parameters<Archive["archive"]>[0], id: number, thread: number, signature: string): ExternalEvent {
    const { account, parsed: p, cursor, uid, internalDate } = a;
    const mailId = `mail:${id}`, threadId = `thread:${thread}`;
    const baseId = p.messageId ? p.messageId.slice(1, -1) : `uid-${cursor.validity}-${uid}`;
    const different = p.messageId && this.db.prepare("SELECT 1 FROM mail WHERE account=? AND message_id=? AND id<? LIMIT 1")
      .get(account.id, p.messageId, id);
    const eventId = `pa-mail:${account.id}:${baseId}${different ? "#" + digest(signature).slice(0, 12) : ""}`;
    const safeAddr = (addr: Addr) => ({ address: chars(clean(addr.address), 160), ...(addr.name ? { name: chars(clean(addr.name), 96) } : {}) });
    const from = safeAddr(p.from[0] ?? { address: "" });
    const excerpt = chars(clean(p.text), 200);
    const subject = chars(clean(p.subject), 220);
    const data = {
      account: account.id, owner: account.owner, address: chars(clean(account.address), 254), mailId, threadId, from, subject, excerpt,
      to: p.to.slice(0, 6).map(safeAddr), cc: p.cc.slice(0, 6).map(safeAddr), hasAttachments: p.attachments.length > 0, isReply: !!p.inReplyTo,
      ownerNote: a.owner?.verified ? chars(a.owner.text.replace(/[\p{Cc}\p{Cf}]/gu, c => c === "\n" ? c : " "), 800) : undefined,
    };
    while (Buffer.byteLength(JSON.stringify(data)) > 4096) {
      if (data.to.length || data.cc.length) (data.cc.length ? data.cc : data.to).pop();
      else if (data.ownerNote && [...data.ownerNote].length > 200) data.ownerNote = chars(data.ownerNote, [...data.ownerNote].length - 50);
      else { data.subject = chars(data.subject, 100); data.excerpt = chars(data.excerpt, 80); }
    }
    return {
      id: eventId, source: "pa-mail", kind: "mail.new", occurredAt: internalDate, asked: false, trust: "external", refs: [mailId, threadId],
      summary: chars(`${addrText(from) || "未知发件人"} 发来《${subject || "无主题"}》${excerpt ? `：${excerpt}` : ""}`, 500), data,
    };
  }

  enqueue(account: string, event: ExternalEvent, now: number): void {
    this.db.prepare("INSERT OR IGNORE INTO outbox(id,account,created,event) VALUES (?,?,?,?)").run(event.id, account, now, JSON.stringify(event));
  }

  statistics(account: string) {
    const { n, latest } = this.db.prepare("SELECT count(*) AS n,max(date) AS latest FROM mail WHERE account=?").get(account)!;
    const last = this.db.prepare("SELECT max(completed_at) AS last FROM cursors WHERE account=?").get(account)!.last;
    const pending = this.db.prepare("SELECT count(*) AS n FROM outbox WHERE account=?").get(account)!.n;
    return { mailCount: Number(n), lastMailAt: typeof latest === "string" ? latest : undefined,
      lastSyncAt: typeof last === "number" ? new Date(last).toISOString() : undefined, pendingEvents: Number(pending) };
  }

  search(q: SearchQuery): SearchResult[] {
    const where: string[] = [];
    const args: SQLInputValue[] = [];
    const words = q.text?.trim().split(/\s+/u).filter(Boolean) ?? [];
    const filter = (expr: string, ...values: SQLInputValue[]) => { where.push(expr); args.push(...values); };
    const like = (value: string) => "%" + value.replace(/[\\%_]/g, "\\$&") + "%";
    if (q.account) filter("m.account=?", q.account);
    if (q.folder) filter("(m.folder=? OR EXISTS (SELECT 1 FROM locations l WHERE l.mail_id=m.id AND l.folder=?))", q.folder, q.folder);
    if (q.since) filter("m.date>=?", queryDate(q.since));
    if (q.until) filter("m.date<=?", queryDate(q.until, true));
    if (q.from) filter("m.sender LIKE ? ESCAPE '\\'", like(q.from));
    if (q.to) filter("m.recipient LIKE ? ESCAPE '\\'", like(q.to));
    if (q.person) filter("(m.sender LIKE ? ESCAPE '\\' OR m.recipient LIKE ? ESCAPE '\\')", like(q.person), like(q.person));
    for (const word of words) {
      if ([...word].length < 3) {
        filter("(m.subject LIKE ? ESCAPE '\\' OR m.sender LIKE ? ESCAPE '\\' OR m.recipient LIKE ? ESCAPE '\\' OR m.body LIKE ? ESCAPE '\\')", ...Array<SQLInputValue>(4).fill(like(word)));
      } else filter("m.id IN (SELECT rowid FROM mail_fts WHERE mail_fts MATCH ?)", '"' + word.replaceAll('"', '""') + '"');
    }
    const replied = `EXISTS (SELECT 1 FROM mail s WHERE s.thread=m.thread AND s.account=m.account
      AND (s.date>m.date OR (s.date=m.date AND s.id>m.id))
      AND (s.folder='sent' OR EXISTS (SELECT 1 FROM locations l WHERE l.mail_id=s.id AND l.folder='sent')))`;
    if (q.unrepliedOnly) filter(`NOT ${replied}`);
    const rows = this.db.prepare(`SELECT m.*, ${replied} AS replied FROM mail m ${where.length ? "WHERE " + where.join(" AND ") : ""}
      ORDER BY m.date DESC,m.id DESC LIMIT ? OFFSET ?`).all(...args, integer(q.limit, 20, 1, 100), integer(q.offset, 0, 0)) as unknown as MailRow[];
    return rows.map(row => {
      const view = JSON.parse(row.view) as MailView;
      return { id: `mail:${row.id}`, account: row.account, folder: q.folder ?? row.folder, from: view.from, to: view.to, subject: view.subject,
        date: row.date, threadId: `thread:${row.thread}`, excerpt: excerpt(row.body, words), hasAttachments: !!view.attachments.length, replied: !!row.replied };
    });
  }

  row(id: string): MailRow {
    const row = this.db.prepare("SELECT * FROM mail WHERE id=?").get(recordId(id, "mail")) as unknown as MailRow | undefined;
    if (!row) throw new MailError(`存档中找不到 ${id}。`);
    return row;
  }

  read(q: ReadQuery): ReadResult {
    const offset = integer(q.offset, 0, 0), maxChars = integer(q.maxChars, 20_000, 1);
    let thread: number;
    let account: string;
    let rows: MailRow[];
    if (q.id.startsWith("thread:")) {
      const id = recordId(q.id, "thread");
      const found = this.db.prepare("SELECT account, coalesce(merged_into,id) AS thread FROM threads WHERE id=?").get(id);
      if (!found) throw new MailError(`存档中找不到 ${q.id}。`);
      thread = Number(found.thread);
      account = String(found.account);
      rows = this.db.prepare("SELECT * FROM mail WHERE thread=? AND account=? ORDER BY date,id").all(thread, account) as unknown as MailRow[];
    } else {
      const row = this.row(q.id);
      rows = [row];
      thread = row.thread;
      account = row.account;
    }
    return { threadId: `thread:${thread}`, account, messages: rows.map(row => {
      const view = JSON.parse(row.view) as MailView;
      const body = [...row.body];
      return { ...view, id: `mail:${row.id}`, text: body.slice(offset, offset + maxChars).join(""),
        nextOffset: body.length > offset + maxChars ? offset + maxChars : undefined,
        attachments: (view.attachments as ArchivedAttachment[]).map(({ index, name, mime, size }) => ({ index, name, mime, size })),
      };
    }) };
  }

  attachment(id: string, index: number): { account: string; attachment: ArchivedAttachment; locations: Location[] } {
    const row = this.row(id);
    const attachment = (JSON.parse(row.view).attachments as ArchivedAttachment[]).find(a => a.index === index);
    if (!attachment) throw new MailError("找不到这个附件。");
    const locations = this.db.prepare("SELECT path,validity,uid FROM locations WHERE mail_id=? ORDER BY folder,path").all(row.id) as unknown as Location[];
    return { account: row.account, attachment, locations };
  }
}

function queryDate(value: string, end = false): string {
  if (/^\d{4}-\d\d-\d\d$/.test(value)) {
    const day = new Date(value + "T00:00:00");
    const [year, month, date] = value.split("-").map(Number);
    if (day.getFullYear() !== year || day.getMonth() + 1 !== month || day.getDate() !== date) {
      throw new MailError("日期格式有误，请用 YYYY-MM-DD 或 ISO 时间。");
    }
    if (end) day.setDate(day.getDate() + 1);
    return new Date(+day - Number(end)).toISOString();
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new MailError("日期格式有误，请用 YYYY-MM-DD 或 ISO 时间。");
  return new Date(ms).toISOString();
}
function integer(x: number | undefined, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER): number {
  return Number.isFinite(x) ? Math.max(min, Math.min(max, Math.trunc(x!))) : fallback;
}
