import type { FetchMessageObject, ImapFlow } from "imapflow";
import { Archive, DAY, type Cursor, type FetchRetry } from "./archive.ts";
import { loginHelp, type Account } from "./config.ts";
import { dateIso, FetchUnavailable, HEADER_LIMIT, mailHeader, parseMail, requiredPart, type ParsedMail } from "./mime.ts";
import { verifyOwner } from "./owner.ts";
import { folders, imapClient, mailConnectionIssue, rejectedLogin } from "./protocol.ts";
import type { AccountStatus, ServiceOptions, Timing } from "./types.ts";

export type LiveStatus = Pick<AccountStatus, "state" | "mode" | "detail" | "backfilling">;
interface WorkerOptions {
  timing: Timing;
  now: () => number;
  owners: () => Set<string>;
  dnsResolver?: ServiceOptions["dnsResolver"];
  outbox: () => void;
  warn: () => void;
  changed: (status: LiveStatus) => void;
}

export class Worker {
  readonly account: Account;
  readonly archive: Archive;
  readonly options: WorkerOptions;
  private currentStatus: LiveStatus = { state: "connecting" };
  get status(): LiveStatus { return this.currentStatus; }
  private set status(status: LiveStatus) {
    this.currentStatus = { backfilling: this.currentStatus.backfilling, ...status };
    this.options.changed(this.currentStatus);
  }
  private client?: ImapFlow;
  private running?: Promise<void>;
  private retry?: ReturnType<typeof setTimeout>;
  private poll?: ReturnType<typeof setTimeout>;
  private fetchRetry?: ReturnType<typeof setTimeout>;
  private closed = false;
  private readonly abort = new AbortController();
  private pending = false;
  private withSent = false;
  private idling = false;
  private connecting = false;
  private connectedAt = 0;
  private failures = 0;
  private authSuspect = false;
  private loginActive: boolean;
  private sent?: string;

  constructor(account: Account, archive: Archive, options: WorkerOptions) {
    this.account = account;
    this.archive = archive;
    this.options = options;
    this.loginActive = !!archive.db.prepare("SELECT active FROM auth WHERE account=?").get(account.id)?.active;
  }

  request(sent = true): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.retry) {
      if (this.status.state === "needs-login" || this.authSuspect) return Promise.resolve();
      clearTimeout(this.retry);
      this.retry = undefined;
    }
    this.pending = true;
    this.withSent ||= sent;
    return this.running ??= Promise.resolve().then(() => this.drain()).catch(() => {
      this.options.warn();
      if (!this.closed) this.disconnect(undefined);
    }).finally(() => {
      this.running = undefined;
      if (this.pending && !this.retry && !this.closed) void this.request(this.withSent);
      else this.idle();
    });
  }

  private async drain(): Promise<void> {
    while (this.pending && !this.closed) {
      this.pending = false;
      const sent = this.withSent;
      this.withSent = false;
      try {
        const client = this.client?.usable ? this.client : await this.connect();
        if (this.closed) return;
        await this.scan(client, "INBOX", "inbox", sent);
        if (sent && this.account.syncSent) this.sent = (await folders(client, this.account)).sent;
        if (sent && this.account.syncSent && this.sent && this.sent.toUpperCase() !== "INBOX") {
          await this.scan(client, this.sent, "sent");
          await client.mailboxOpen("INBOX", { readOnly: true });
          this.pending = true;
        }
        if (sent || !this.poll) this.schedulePoll();
        this.options.outbox();
      } catch (error) {
        if (!this.closed) this.disconnect(error);
        break;
      }
    }
  }

  private async connect(): Promise<ImapFlow> {
    const { account, options } = this;
    if (!this.authSuspect && !this.loginActive) this.status = { state: this.failures ? "reconnecting" : "connecting" };
    const client = this.client = imapClient(account, options.timing);
    client.on("exists", info => {
      if (this.client === client && info.path.toUpperCase() === "INBOX" && info.count > info.prevCount) void this.request(false);
    });
    client.on("close", () => {
      if (!this.closed && this.client === client && !this.running && !this.connecting) this.disconnect(undefined);
    });
    this.connecting = true;
    try { await client.connect(); }
    finally { this.connecting = false; }
    if (this.closed) { client.close(); return client; }
    this.sent = undefined;
    this.connectedAt = Date.now();
    this.authSuspect = false;
    if (this.loginActive) {
      this.archive.db.prepare("UPDATE auth SET active=0 WHERE account=?").run(account.id);
      this.loginActive = false;
    }
    this.status = { state: "connected", mode: client.capabilities.has("IDLE") ? "idle" : "poll" };
    return client;
  }

  private schedulePoll(): void {
    clearTimeout(this.poll);
    this.poll = setTimeout(() => {
      this.poll = undefined;
      void this.request();
    }, this.options.timing.pollMs || this.account.pollSeconds * 1000);
  }

  private disconnect(error: unknown): void {
    const client = this.client;
    const { timing, now } = this.options;
    this.client = undefined;
    this.idling = false;
    clearTimeout(this.poll);
    this.poll = undefined;
    clearTimeout(this.fetchRetry);
    this.fetchRetry = undefined;
    client?.close();
    let delay: number;
    if (rejectedLogin(error)) {
      if (this.loginActive || this.authSuspect) {
        this.status = { state: "needs-login", detail: loginHelp(this.account.provider, this.account.id) };
        delay = timing.authRetryMs;
        if (!this.loginActive) {
          const { id, address, provider } = this.account;
          this.archive.store.transaction(() => {
            const episode = Number(this.archive.db.prepare(`INSERT INTO auth VALUES (?,1,1)
              ON CONFLICT(account) DO UPDATE SET episode=episode+1,active=1 RETURNING episode`).get(id)!.episode);
            this.archive.enqueue(id, {
              id: `pa-mail:${id}:account-login-${episode}`, source: "pa-mail", kind: "mail.account", occurredAt: new Date(now()).toISOString(),
              asked: true, trust: "system", refs: [], summary: `${address} 的邮箱授权码被拒绝。${loginHelp(provider, id)}`,
            }, now());
          });
          this.loginActive = true;
          this.options.outbox();
        }
      } else {
        this.authSuspect = true;
        this.status = { state: "reconnecting", detail: "邮箱拒绝了登录，稍后会复试一次。" };
        delay = timing.authConfirmMs;
      }
    } else {
      if (this.connectedAt && Date.now() - this.connectedAt >= 30_000) this.failures = 0;
      const backoff = Math.min(timing.reconnectMaxMs, timing.reconnectMinMs * 2 ** Math.min(30, this.failures++));
      delay = Math.min(timing.reconnectMaxMs, Math.max(1, Math.round(backoff * (0.8 + Math.random() * 0.4))));
      this.status = this.loginActive ? { state: "needs-login", detail: loginHelp(this.account.provider, this.account.id) }
        : { state: "reconnecting", detail: mailConnectionIssue("IMAP", error) };
    }
    this.connectedAt = 0;
    clearTimeout(this.retry);
    this.retry = setTimeout(() => {
      this.retry = undefined;
      void this.request();
    }, delay);
  }

  private idle(): void {
    const client = this.client;
    if (this.closed || this.idling || this.running || !client?.usable || !client.capabilities.has("IDLE")) return;
    this.idling = true;
    void client.idle().then(ok => {
      if (client !== this.client) return;
      this.idling = false;
      if (ok === false) { this.status = { ...this.status, mode: "poll" }; return; }
      if (!this.running) setImmediate(() => this.idle());
    }, error => {
      if (client !== this.client) return;
      this.idling = false;
      if (!this.running && !this.closed) this.disconnect(error);
    });
  }

  private async scan(client: ImapFlow, path: string, folder: "inbox" | "sent", refresh = true): Promise<void> {
    const { account, archive, options } = this;
    const started = options.now();
    const box = !refresh && client.mailbox && client.mailbox.path === path && client.mailbox.readOnly
      ? client.mailbox : await client.mailboxOpen(path, { readOnly: true });
    const validity = String(box.uidValidity);
    const status = box.uidNext ? undefined : await client.status(path, { uidNext: true });
    const next = box.uidNext || (status ? status.uidNext : undefined);
    if (!next || !box.uidValidity) throw new Error("服务器没返回收信所需的 UIDNEXT 或 UIDVALIDITY。");
    const cursor = archive.openCursor(account, path, validity, next, started);
    const search = async (query: Parameters<ImapFlow["search"]>[0]) => {
      const uids = await client.search(query, { uid: true });
      if (!uids) throw new Error("服务器没有完成 UID 搜索。");
      return uids;
    };
    const min = cursor.last_uid + 1;
    const retries = new Map(archive.retries(account.id, path, validity).map(row => [row.uid, row]));
    const backfilling = min < cursor.baseline || [...retries.keys()].some(uid => uid < cursor.baseline);
    if (backfilling) this.status = { ...this.status, backfilling: true };
    const backfill = min < cursor.baseline
      ? await search({ uid: `${min}:${cursor.baseline - 1}`, since: new Date(cursor.since - DAY) }) : [];
    const live = Math.max(min, cursor.baseline);
    const uids = [...new Set([...retries.keys(), ...backfill.filter(uid => uid >= min && uid < cursor.baseline),
      ...(await search({ uid: `${live}:*` })).filter(uid => uid >= live)])].sort((a, b) => a - b);
    for (const uid of uids) {
      if (this.closed) return;
      await this.readUid(client, path, folder, cursor, uid, started, retries.get(uid), () => search({ uid: String(uid) }));
    }
    if (!client.usable || this.closed) return;
    archive.finish(account.id, path, started, cursor.baseline - 1);
    if (backfilling) this.status = { ...this.status, backfilling: archive.isBackfilling(account.id) };
    if (archive.retries(account.id, path, validity).length && !this.fetchRetry) {
      this.fetchRetry = setTimeout(() => {
        this.fetchRetry = undefined;
        void this.request();
      }, options.timing.reconnectMinMs);
    }
  }

  private async readUid(client: ImapFlow, path: string, folder: "inbox" | "sent", cursor: Cursor, uid: number, started: number,
    retry: FetchRetry | undefined, find: () => Promise<number[]>): Promise<void> {
    const { archive, account, options } = this;
    let meta: FetchMessageObject | undefined;
    let header: Buffer | undefined;
    let internalDate = retry?.internal_date ?? new Date(started).toISOString();
    let parsed: ParsedMail;
    let parseError: string | undefined;
    try {
      if (retry?.attempts === 3) throw new FetchUnavailable();
      const fetched = await client.fetchOne(String(uid), { uid: true, bodyStructure: true, internalDate: true, size: true,
        threadId: client.capabilities.has("X-GM-EXT-1") }, { uid: true, binary: false }).catch(() => false as const);
      if (fetched && fetched.uid === uid) {
        meta = fetched;
        internalDate = dateIso(meta.internalDate, started);
        if (uid < cursor.baseline && Date.parse(internalDate) < cursor.since) {
          archive.store.transaction(() => archive.resolveFetch(account.id, path, cursor.validity, uid));
          return;
        }
      }
      header = await requiredPart(client, uid, "HEADER", HEADER_LIMIT);
      if (!meta) throw new FetchUnavailable();
      const base = mailHeader(header, internalDate);
      parsed = await parseMail(client, meta, base, (from, recipients) => account.owner === "pa" && from.length === 1
        && options.owners().has(from[0].address.toLowerCase())
        && recipients.some(recipient => recipient.address.toLowerCase() === account.address.toLowerCase()));
    } catch (error) {
      if (this.closed) return;
      if (error instanceof FetchUnavailable) {
        const existing = client.usable ? await find().catch(() => undefined) : undefined;
        if (existing && !existing.includes(uid)) {
          archive.store.transaction(() => archive.resolveFetch(account.id, path, cursor.validity, uid));
          return;
        }
        const attempts = archive.deferFetch(account.id, path, cursor.validity, uid, retry, header, meta && internalDate, meta?.size, !!existing);
        if (!existing || !client.usable) throw new Error("暂时无法确认邮件是否仍在服务器上。");
        if (attempts < 3) return;
        if (!header && !retry?.header) header = await requiredPart(client, uid, "HEADER", HEADER_LIMIT).catch(() => undefined);
        parseError = "服务器连续三次未能提供完整邮件。";
      } else parseError = "这封邮件的 MIME 结构或正文无法解析。";
      const saved = header ?? (retry?.header ? Buffer.from(retry.header) : undefined);
      const base = mailHeader(saved, internalDate);
      parsed = { ...base, subject: base.subject || "无法解析的邮件", text: "", truncated: false,
        attachments: [], bodySize: meta?.size ?? retry?.size ?? 0 };
    }
    const owner = parseError ? undefined : await verifyOwner(client, account, options.owners(), parsed, uid, meta?.size, options.dnsResolver, this.abort.signal);
    if (this.closed) return;
    archive.archive({ account, path, folder, cursor, uid, parsed, parseError, owner, gmailThread: meta?.threadId, internalDate, now: options.now() });
  }

  async stop(): Promise<void> {
    this.closed = true;
    this.abort.abort();
    clearTimeout(this.retry);
    clearTimeout(this.fetchRetry);
    clearTimeout(this.poll);
    this.poll = undefined;
    this.client?.close();
    await this.running;
  }
}
