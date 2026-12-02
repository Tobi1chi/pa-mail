import { createWriteStream, existsSync } from "node:fs";
import { rename, stat, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { DatabaseSync } from "node:sqlite";
import type { ImapFlow } from "imapflow";
import { Archive } from "./archive.ts";
import { attachmentPath } from "./attachment-cache.ts";
import { configStamp, loadConfig, loginHelp, type Account } from "./config.ts";
import { Drafts } from "./drafts.ts";
import { DraftStore, draftView } from "./draft-store.ts";
import { Outbox } from "./outbox.ts";
import { folders, imapClient, mailConnectionIssue, verifySmtp } from "./protocol.ts";
import { Store, tryLease } from "./store.ts";
import { Worker, type LiveStatus } from "./sync.ts";
import { MailError } from "./types.ts";
import type { AccountStatus, CheckPart, DraftInput, MailService, Publisher, ReadQuery, SearchQuery, SendInput, SendOptions, ServiceOptions, Timing } from "./types.ts";

export * from "./types.ts";
export { BODY_LIMIT } from "./mime.ts";

const defaults: Timing = {
  reconnectMinMs: 1000, reconnectMaxMs: 300_000, authConfirmMs: 60_000, authRetryMs: 1_800_000, pollMs: 0,
  connectTimeoutMs: 30_000, socketTimeoutMs: 300_000, smtpTimeoutMs: 60_000, outboxRetryMs: 15_000,
  sentCheckMs: [0, 5_000, 20_000], unknownCheckMs: [0, 10_000, 60_000], configPollMs: 2_000,
};

class Service implements MailService {
  private readonly options: ServiceOptions;
  private readonly timing: Timing;
  private readonly now: () => number;
  private store?: Store;
  private archive?: Archive;
  private drafts?: Drafts;
  private outbox?: Outbox;
  private lease?: DatabaseSync;
  private configTimer?: ReturnType<typeof setInterval>;
  private leaseTimer?: ReturnType<typeof setInterval>;
  private config = { accounts: [] as Account[], owners: new Set<string>(), stamp: "#" };
  private workers = new Map<string, Worker>();
  private readonly shortClients = new Set<ImapFlow>();
  private configWork?: Promise<void>;
  private closing?: Promise<void>;
  private started = false;
  private stopping = false;
  private publisher?: Publisher;
  private publisherGeneration = 0;

  constructor(options: ServiceOptions) {
    this.options = options;
    this.timing = { ...defaults, ...options.timing };
    this.now = options.now ?? Date.now;
  }

  private data(): Archive {
    if (this.stopping) throw new MailError("邮件服务正在停止。");
    if (!this.archive) {
      this.store = new Store(this.options.dataDir);
      this.archive = new Archive(this.store);
    }
    return this.archive;
  }

  async start(): Promise<void> {
    await this.closing;
    if (this.started) return;
    const archive = this.data();
    this.started = true;
    this.reload();
    this.outbox = new Outbox(archive.store, this.now, this.timing.outboxRetryMs,
      () => this.options.mode === "client" || !!this.lease,
      () => this.options.logger?.warn("一条待发邮件事件暂时无法交付，稍后重试。"));
    this.drafts = new Drafts(archive, {
      now: this.now, timing: this.timing, account: id => this.account(id), imap: (account, fn) => this.imap(account, fn),
      warn: message => this.options.logger?.warn(message),
    });
    this.configTimer = setInterval(() => this.reload(), this.timing.configPollMs);
    if (this.options.mode === "client") this.configTimer.unref();
    else {
      this.acquire();
      this.leaseTimer = setInterval(() => this.acquire(), 5_000);
    }
    this.outbox.set(this.publisher);
  }

  private acquire(): void {
    if (this.lease || this.stopping) return;
    try {
      this.lease = tryLease(this.options.dataDir);
      if (this.lease) {
        this.data().db.exec("DELETE FROM account_live");
        this.updateWorkers();
        this.outbox?.kick();
      }
    } catch {
      this.lease?.close();
      this.lease = undefined;
      this.options.logger?.warn("暂时无法取得邮件同步锁，稍后重试。");
    }
  }

  private reload(): void {
    if (this.stopping || this.configWork) return;
    try {
      const stamp = configStamp(this.options.dataDir);
      if (this.config.stamp === stamp) return;
      this.config = { ...loadConfig(this.options.dataDir), stamp };
      const next = new Map(this.config.accounts.map(a => [a.id, a]));
      const stopping: Promise<void>[] = [];
      for (const [id, worker] of this.workers) {
        if (JSON.stringify(next.get(id)) === JSON.stringify(worker.account)) continue;
        this.workers.delete(id);
        stopping.push(worker.stop());
        this.archive?.db.prepare("DELETE FROM account_live WHERE id=?").run(id);
      }
      if (stopping.length) {
        this.configWork = Promise.allSettled(stopping).then(() => {}).finally(() => {
          this.configWork = undefined;
          this.updateWorkers();
        });
      } else this.updateWorkers();
      this.drafts?.kick();
    } catch {
      this.options.logger?.warn("邮件配置暂时无法读取，请检查 config.json 和 secrets.json。");
    }
  }

  private updateWorkers(): void {
    if (!this.lease || this.stopping || this.configWork) return;
    const archive = this.data();
    for (const account of this.config.accounts) {
      if (!account.enabled || account.issue || this.workers.has(account.id)) continue;
      const worker = new Worker(account, archive, {
        now: this.now, timing: this.timing, owners: () => this.config.owners,
        dnsResolver: this.options.dnsResolver, outbox: () => this.outbox?.kick(),
        warn: () => this.options.logger?.warn("暂时无法更新一条邮件同步记录。"),
        changed: live => this.updateStatus(account.id, live),
      });
      this.workers.set(account.id, worker);
      this.updateStatus(account.id, worker.status);
      void worker.request();
    }
  }

  private updateStatus(id: string, live: LiveStatus): void {
    try {
      this.store?.db.prepare("INSERT OR REPLACE INTO account_live (id,status) VALUES (?,?)").run(id, JSON.stringify(live));
    } catch { this.options.logger?.warn("暂时无法写入邮件账号状态。"); }
  }

  private daemonStatus(): Map<string, LiveStatus> {
    if (this.lease || !existsSync(join(this.options.dataDir, "sync.lock.sqlite"))) return new Map();
    const lock = tryLease(this.options.dataDir);
    if (lock) { lock.close(); return new Map(); }
    return new Map(this.data().db.prepare("SELECT id,status FROM account_live").all()
      .map(row => [String(row.id), JSON.parse(String(row.status)) as LiveStatus]));
  }

  status(): AccountStatus[] {
    if (!this.started) this.reload();
    const daemon = this.daemonStatus();
    return this.config.accounts.map(account => {
      const live = this.workers.get(account.id)?.status ?? daemon.get(account.id);
      const state = !account.enabled ? "disabled" : account.issue ? "needs-config"
        : live?.state ?? (this.started && this.options.mode !== "client" ? this.lease ? "connecting" : "standby" : "stopped");
      return { id: account.id, owner: account.owner, address: account.address, provider: account.provider, state,
        mode: live?.mode, backfilling: live?.backfilling, detail: account.issue ?? live?.detail, ...this.data().statistics(account.id) };
    });
  }

  async syncNow(accountId?: string): Promise<void> {
    await this.start();
    this.reload();
    await this.configWork;
    if (accountId && !this.config.accounts.some(a => a.id === accountId)) throw new Error(`找不到邮箱账号 ${accountId}。`);
    await Promise.all([...this.workers.values()].filter(worker => !accountId || worker.account.id === accountId).map(worker => worker.request()));
  }

  private account(id?: string): Account {
    const a = this.config.accounts.find(account => account.id === id);
    if (!a) {
      const choices = this.config.accounts.filter(account => account.enabled && !account.issue)
        .map(account => `${account.id}（${account.address}）`).join("、");
      const message = id ? `找不到邮箱账号 ${id}。` : "新邮件需要指定发信账号。";
      throw new MailError(message + (choices ? `可选账号：${choices}。` : "目前没有可用的邮箱账号。"));
    }
    if (!a.enabled) throw new MailError(`邮箱账号 ${id} 已停用。`);
    if (a.issue) throw new MailError(`邮箱账号 ${id}：${a.issue}`);
    return a;
  }

  private async imap<T>(account: Account, action: (client: ImapFlow) => Promise<T>): Promise<T> {
    if (this.stopping) throw new Error("邮件服务正在停止。");
    const client = imapClient(account, this.timing);
    this.shortClients.add(client);
    try { await client.connect(); return await action(client); }
    finally { client.close(); this.shortClients.delete(client); }
  }

  async listFolders(id: string) {
    await this.start();
    const a = this.account(id);
    try { return await this.imap(a, async client => (await folders(client, a)).all); }
    catch (error) { throw new Error(mailConnectionIssue("IMAP", error)); }
  }

  async checkAccount(id: string) {
    await this.start();
    let a: Account;
    try { a = this.account(id); }
    catch (error) {
      const detail = (error as Error).message;
      return { imap: { ok: false, detail }, smtp: { ok: false, detail }, idle: false };
    }
    let idle = false, drafts: string | undefined, sent: string | undefined;
    const check = async (protocol: "IMAP" | "SMTP", fn: () => Promise<void>): Promise<CheckPart> => {
      try { await fn(); return { ok: true, detail: `${protocol} 登录成功。` }; }
      catch (error) { return { ok: false, detail: `${mailConnectionIssue(protocol, error)} ${loginHelp(a.provider, a.id)}` }; }
    };
    const [imap, smtp] = await Promise.all([
      check("IMAP", () => this.imap(a, async client => {
        const found = await folders(client, a);
        idle = client.capabilities.has("IDLE");
        drafts = found.drafts;
        sent = found.sent;
      })),
      check("SMTP", () => verifySmtp(a, this.timing)),
    ]);
    return { imap, smtp, idle, drafts, sent };
  }

  search(q: SearchQuery) { return this.data().search(q); }
  read(q: ReadQuery) {
    const result = this.data().read(q);
    const account = this.config.accounts.find(a => a.id === result.account);
    if (account?.provider === "gmail") {
      for (const message of result.messages) {
        if (message.messageId) message.webUrl = "https://mail.google.com/mail/u/" +
          encodeURIComponent(account.address) + "/#search/" +
          encodeURIComponent("rfc822msgid:" + message.messageId.replace(/^<|>$/g, ""));
      }
    }
    return result;
  }

  async fetchAttachment(mailId: string, index: number) {
    await this.start();
    const archive = this.data();
    const { account, attachment, locations } = archive.attachment(mailId, index);
    const path = attachmentPath(archive.store, mailId, index, attachment.name);
    const temp = `${path}.${randomUUID()}.tmp`;
    if (!existsSync(path)) {
      const a = this.account(account);
      try {
        await this.imap(a, async client => {
          for (const location of locations) {
            const box = await client.mailboxOpen(location.path, { readOnly: true });
            if (String(box.uidValidity) !== location.validity) continue;
            const { content } = await client.download(String(location.uid), attachment.part, { uid: true, binary: false, decodeText: false });
            if (!content) continue;
            await pipeline(content, createWriteStream(temp, { flags: "wx", mode: 0o600 }));
            await rename(temp, path);
            return;
          }
        });
      } catch { throw new MailError("暂时无法下载附件，请检查邮箱连接后再试。"); }
      finally { if (existsSync(temp)) await unlink(temp); }
    }
    if (!existsSync(path)) throw new MailError("服务器上已找不到这份附件。");
    return { path, name: attachment.name, mime: attachment.mime, size: (await stat(path)).size };
  }

  async draft(d: DraftInput) { await this.start(); return this.drafts!.draft(d); }
  getDraft(id: string) {
    return this.drafts?.get(id) ?? draftView(new DraftStore(this.data().store).get(id));
  }
  listDrafts() { return this.drafts?.list() ?? new DraftStore(this.data().store).list(); }

  async prepareSend(id: string, o?: SendOptions) { await this.start(); return this.drafts!.prepare(id, o); }
  async send(p: SendInput) { await this.start(); return this.drafts!.send(p); }

  setPublisher(p: Publisher | undefined): () => void {
    this.publisher = p;
    const generation = ++this.publisherGeneration;
    this.outbox?.set(p);
    return () => {
      if (generation === this.publisherGeneration) this.setPublisher(undefined);
    };
  }

  stop(): Promise<void> {
    if (this.closing) return this.closing;
    this.stopping = true;
    this.started = false;
    clearInterval(this.leaseTimer);
    clearInterval(this.configTimer);
    this.outbox?.stop();
    for (const client of this.shortClients) client.close();
    const workers = [...this.workers.values()];
    this.workers.clear();
    this.closing = Promise.allSettled([...workers.map(w => w.stop()), this.drafts?.stop(), this.configWork]).then(() => {
      this.lease?.close();
      this.store?.db.close();
      this.lease = undefined;
      this.store = undefined;
      this.archive = undefined;
      this.drafts = undefined;
      this.outbox = undefined;
      this.stopping = false;
      this.closing = undefined;
    });
    return this.closing;
  }
}

export function createMailService(options: ServiceOptions): MailService {
  return new Service(options);
}
