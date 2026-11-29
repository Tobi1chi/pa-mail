import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { addrText, Archive } from "./archive.ts";
import { privateDirectory, validAddress, type Account } from "./config.ts";
import { compose, draftContent, draftHasRichContent, forDelivery, parseRecipient } from "./draft-mime.ts";
import { draftFolderAllowed, findDraft, findUpload, removeDraft, sentMessage, type DraftContext } from "./draft-remote.ts";
import { DraftStore, draftQuote, draftView, type DraftRow, type StoredDraftView } from "./draft-store.ts";
import { Deliveries } from "./deliveries.ts";
import { first, messageId, parseHeaders } from "./mime.ts";
import { folders, smtpSend } from "./protocol.ts";
import { tryLease } from "./store.ts";
import { DraftChangedError, MailError, type Addr, type DraftInput, type DraftView, type SendInput, type SendOptions, type SendOutcome, type SendPreview } from "./types.ts";

type Refusal = Extract<SendPreview, { ok: false }>;
const refuse = (reason: Refusal["reason"], message: string, draft?: DraftView): Refusal => ({ ok: false, reason, message, draft });
const unknownWarning = "上一封可能已送达。再次发送可能让对方收到两封。";
const richDraft = "这份服务器草稿含附件或 HTML 正文。请在自己的邮件 App 里修改，或另起一份草稿。";
const lockTimeout = "等待草稿锁已达 15 秒，请稍后再试。";
const notSent = (reason: string, message: string): SendOutcome => ({ status: "not-sent", reason, message });

function terminal(view: DraftView): Refusal | undefined {
  if (view.state === "sent") return refuse("already-sent", "这份草稿已经发送。", view);
  if (view.state === "sent-elsewhere") return refuse("sent-elsewhere", "已在已发送文件夹找到这封信。", view);
  if (view.state === "gone") return refuse("gone", "服务器草稿箱里已经找不到这份草稿。", view);
}

function unique(addresses: Addr[], omit: Set<string>): Addr[] {
  return addresses.filter(({ address }) => {
    const key = address.toLowerCase();
    if (omit.has(key)) return false;
    omit.add(key);
    return true;
  });
}

function replyDate(value: string): string {
  const date = new Date(value);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日 ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export class Drafts {
  private readonly archive: Archive;
  private readonly drafts: DraftStore;
  private readonly deliveries: Deliveries;
  private readonly context: DraftContext;
  private readonly leaseDir: string;
  private readonly operations = new Set<Promise<unknown>>();
  private readonly timer: ReturnType<typeof setInterval>;
  private stopped = false;
  private readonly abort = new AbortController();
  private maintenance?: Promise<void>;

  constructor(archive: Archive, context: DraftContext) {
    this.archive = archive;
    this.drafts = new DraftStore(archive.store);
    this.context = context;
    this.deliveries = new Deliveries(this.drafts, context);
    this.leaseDir = join(archive.store.dir, "draft-locks");
    privateDirectory(this.leaseDir);
    this.timer = setInterval(() => this.kick(), Math.min(1000, context.timing.outboxRetryMs));
    this.timer.unref();
    this.kick();
  }

  private async exclusive<T>(id: string, busy: () => T, work: () => Promise<T>, whileBusy?: () => T | undefined): Promise<T> {
    if (!/^draft:[1-9]\d*$/.test(id)) throw new MailError("草稿编号格式有误。");
    const execute = async (): Promise<T> => {
      const deadline = performance.now() + 15_000;
      const file = `${id.slice(6)}.sqlite`;
      while (!this.stopped) {
        const lock = tryLease(this.leaseDir, file);
        if (lock) {
          try { return await work(); }
          finally { lock.close(); }
        }
        if (!whileBusy) return busy();
        const result = whileBusy();
        if (result !== undefined) return result;
        const remaining = deadline - performance.now();
        if (remaining <= 0) return busy();
        try { await delay(Math.min(50, remaining), undefined, { signal: this.abort.signal }); }
        catch {
          if (this.stopped) break;
          throw new MailError("等待草稿锁时发生错误，请稍后再试。");
        }
        if (performance.now() >= deadline && !this.stopped) return whileBusy() ?? busy();
      }
      throw new MailError("邮件服务已停止。");
    };
    const promise = execute();
    this.operations.add(promise);
    try { return await promise; }
    finally { this.operations.delete(promise); }
  }

  private blocked(id: string): Refusal | undefined {
    const row = this.drafts.db.prepare(`SELECT view,revision,state FROM drafts
      WHERE id=? AND state IN ('sent','sent-elsewhere','gone','sending')`).get(id) as Parameters<typeof draftView>[0] | undefined;
    if (!row) return;
    const view = draftView(row);
    return terminal(view) ?? (view.state === "sending" ? refuse("sending", "这份草稿正在发送，请稍后再试。", view) : undefined);
  }

  get(id: string): DraftView { return draftView(this.drafts.get(id)); }
  list(): DraftView[] { return this.drafts.list(); }

  async draft(input: DraftInput): Promise<DraftView> {
    const id = input.draftId ?? this.drafts.reserve();
    return this.exclusive(id, () => { throw new MailError(lockTimeout); }, async () => {
      if (this.drafts.upload(id)) return this.upload(id);
      let previous: DraftRow | undefined;
      if (input.draftId) {
        const check = await this.inspect(id, {}, true);
        if (!check.ok) {
          if (check.reason === "changed" && check.draft) throw new DraftChangedError(check.draft, check.message);
          throw new MailError(check.message);
        }
        previous = this.drafts.get(id);
        if (previous.folder && await draftHasRichContent(Buffer.from(previous.raw))) throw new MailError(richDraft);
      }
      const old = previous && draftView(previous);
      const replyId = input.replyTo ?? old?.replyToMailId;
      const replyRow = replyId && this.archive.row(replyId);
      const original = replyId ? this.archive.read({ id: replyId, maxChars: 1_048_576 }).messages[0] : undefined;
      const accountId = previous?.account ?? input.account ?? original?.account;
      if (input.account && previous && input.account !== accountId) throw new MailError("草稿只能在原账号里修改。");
      const account = this.context.account(accountId);
      const self = account.address.toLowerCase();
      const mine = original?.from.address.toLowerCase() === self;
      const primary = original ? (original.folder === "sent" && mine ? original.to : original.replyTo.length ? original.replyTo : [original.from]) : [];
      const explicitTo = input.to?.map(parseRecipient) ?? old?.to;
      const explicitCc = input.cc?.map(parseRecipient) ?? (input.replyAll && original ? undefined : old?.cc);
      const explicitBcc = input.bcc?.map(parseRecipient) ?? old?.bcc;
      const explicit = new Set([...explicitTo ?? [], ...explicitCc ?? [], ...explicitBcc ?? []].map(a => a.address.toLowerCase()));
      const omit = new Set([...explicit, self]);
      const to = explicitTo ? unique(explicitTo, new Set()) : unique(primary, omit);
      const extras = input.replyAll && original ? [...primary, ...original.to, ...original.cc] : [];
      const cc = explicitCc ? unique(explicitCc, new Set()) : unique(extras, omit);
      const bcc = explicitBcc ? unique(explicitBcc, new Set()) : [];
      const all = [...to, ...cc, ...bcc];
      if (!all.length) throw new MailError("请至少填写一个收件人。");
      if (!all.every(a => validAddress(a.address))) throw new MailError("有收件人地址格式不正确，请填写单个完整的邮箱地址。");
      const originalSubject = original?.subject ?? "";
      const subject = input.subject ?? old?.subject ?? (original ? (/^\s*(?:re|回复|答复)\s*[:：]/i.test(originalSubject) ? originalSubject : `Re: ${originalSubject}`) : "");
      if (/[\r\n\x00]/.test(subject)) throw new MailError("主题里不能有换行或空字符。");
      let text = input.body;
      const quote = input.quote ?? (previous ? draftQuote(previous) : undefined)
        ?? (old?.replyToMailId ? /\n> /.test(old.text) : true);
      if (original && quote) {
        const quoted = original.text.split(/\r?\n/).map(line => `> ${line}`).join("\n");
        text += `\n\n${replyDate(original.date)}，${addrText(original.from)} 写道：\n${quoted}`;
      }
      const references: string[] = replyRow ? JSON.parse(replyRow.refs) : [];
      if (replyRow && replyRow.in_reply_to) references.push(replyRow.in_reply_to);
      if (original?.messageId) references.push(original.messageId);
      const uniqueRefs = [...new Set(references)];
      // Keep the original root and as many recent references as fit.
      while (uniqueRefs.length > 2 && uniqueRefs.join(" ").length > 1600) uniqueRefs.splice(1, 1);
      const inReplyTo = original?.messageId ?? previous?.in_reply_to ?? undefined;
      const revision = previous ? previous.revision + 1 : 1;
      const now = this.context.now();
      const mid = previous?.message_id ?? `<pa-${randomUUID()}@${account.address.split("@").at(-1)}>`;
      const raw = await compose(account, { id, revision, messageId: mid, now, subject, text, to, cc, bcc, inReplyTo, references: uniqueRefs });
      const local = previous ? !previous.folder : account.folders.drafts === "local";
      const view: DraftView = { draftId: id, account: account.id, revision, state: "draft", ...await draftContent(raw), replyToMailId: replyId };
      if (local) {
        this.drafts.persist({ ...view, quote }, raw, mid, inReplyTo ?? null, now);
        return view;
      }
      let located: Awaited<ReturnType<typeof folders>>;
      try { located = await this.context.imap(account, client => folders(client, account)); }
      catch { throw new MailError("暂时无法读取服务器草稿箱，请检查邮箱连接后再试。"); }
      view.folder = previous?.folder ?? located.drafts;
      if (!view.folder) throw new MailError(`找不到草稿箱。运行 pa-mail folders ${account.id} 查看文件夹，在 config.json 的 folders.drafts 填入路径或 local。可选：${located.all.map(f => f.path).join("、") || "无"}。`, located.all.length > 0);
      if (!draftFolderAllowed(view.folder, located.sent, located.all)) throw new MailError("请选择草稿文件夹，收件箱和已发送文件夹不能用于草稿。");
      this.drafts.stage({ ...view, quote }, raw, mid, inReplyTo ?? null, now, previous);
      return this.upload(id);
    }, () => {
      const blocked = this.blocked(id);
      if (blocked) throw new MailError(blocked.message);
      return undefined;
    });
  }

  private async upload(id: string): Promise<DraftView> {
    const pending = this.drafts.upload(id)!;
    const account = this.context.account(pending.account);
    const { quote, ...next } = JSON.parse(pending.view) as StoredDraftView;
    const previous = pending.base_revision === null ? undefined : this.drafts.get(id);
    let confirmed = pending.attempted === 2;
    for (let attempt = 0; attempt < 2 && !this.stopped; attempt++) {
      try {
        return await this.context.imap(account, async client => {
          let found = await findUpload(client, pending.folder, pending.message_id, id, next.revision, previous);
          if (!found && !confirmed) {
            this.drafts.db.prepare("UPDATE draft_uploads SET attempted=1 WHERE id=?").run(id);
            const appended = await client.append(pending.folder, Buffer.from(pending.raw), ["\\Draft", "\\Seen"]);
            if (!appended) throw new Error("服务器未确认草稿上传。");
            confirmed = true;
            this.drafts.db.prepare("UPDATE draft_uploads SET attempted=2 WHERE id=?").run(id);
            found = await findUpload(client, pending.folder, pending.message_id, id, next.revision, previous, appended.uid);
          }
          if (!found) throw new Error("服务器暂未返回已保存的草稿。");
          const view = { ...next, ...await draftContent(found.raw) };
          this.drafts.finishUpload({ ...pending, message_id: found.messageId }, { ...view, quote }, found.raw, found.uid, found.validity);
          if (previous) {
            try { await removeDraft(client, previous, account); }
            catch { this.context.warn("新版草稿已保存，暂时无法清理旧版草稿。"); }
          }
          return view;
        });
      } catch {
        // An APPEND may have succeeded before the connection went away.
      }
    }
    throw new MailError(`暂时无法确认草稿 ${id} 是否存入服务器。服务会先查找它，再继续上传。`);
  }

  private async inspect(id: string, options: SendOptions = {}, editing = false): Promise<SendPreview> {
    if (this.drafts.upload(id)) return refuse("sending", "服务器草稿仍在保存，稍后再确认。");
    let row = this.drafts.get(id);
    let view = draftView(row);
    if (options.revision !== undefined && options.revision !== row.revision) return refuse("stale-revision", "草稿版本已经改变，请查看最新版。", view);
    const done = terminal(view);
    if (done) return done;
    try {
      const account = this.context.account(row.account);
      if (row.state === "sending" || row.state === "unknown") {
        await this.deliveries.process(id, account, options.resendUnknown);
        row = this.drafts.get(id);
        view = draftView(row);
        const known = terminal(view);
        if (known) return known;
        if (!options.resendUnknown) return refuse("unknown", "上一次发送结果不明，已保留这份草稿。", view);
      }
      if (row.folder || !editing) {
        const result = await this.context.imap(account, async client => {
          const found = row.folder ? await findDraft(client, row) : undefined;
          const { sent } = await folders(client, account);
          const already = sent && (await sentMessage(client, sent, row.message_id, row.folder && !found ? row : undefined) ||
            (found && found.messageId !== row.message_id && await sentMessage(client, sent, found.messageId)));
          if (already || (row.folder && !found)) {
            const state = already ? "sent-elsewhere" : "gone";
            this.drafts.state(id, state);
            return refuse(state, already ? "已在已发送文件夹找到这封信。" : "服务器草稿箱里已经找不到这份草稿。", { ...view, state });
          }
          if (!found) return;
          const server = await draftContent(found.raw);
          const changed = server.contentHash !== view.contentHash || found.messageId !== row.message_id;
          const updated = changed ? { ...view, ...server, revision: row.revision + 1 } : view;
          this.drafts.persist({ ...updated, quote: draftQuote(row) }, found.raw, found.messageId,
            messageId(first(parseHeaders(found.raw), "in-reply-to")) ?? null, row.created, found.uid, found.validity);
          if (changed) return refuse("changed", editing && await draftHasRichContent(found.raw) ? richDraft : "邮件 App 里的草稿已修改，请先确认新版。", updated);
        });
        if (result) return result;
      }
      return { ok: true, draft: view, warning: row.state === "unknown" ? unknownWarning : undefined };
    } catch {
      return refuse("account", "暂时无法核对草稿，请检查邮箱配置或网络后再试。", view);
    }
  }

  prepare(id: string, options?: SendOptions): Promise<SendPreview> {
    return this.exclusive<SendPreview>(id, () => refuse("sending", lockTimeout), () => this.inspect(id, options), () => this.blocked(id));
  }

  send(input: SendInput): Promise<SendOutcome> {
    return this.exclusive<SendOutcome>(input.draftId, () => notSent("sending", lockTimeout), async () => {
      if (!Number.isSafeInteger(input.revision) || input.revision < 1) return notSent("stale-revision", "请提供已确认的草稿版本。");
      const preview = await this.inspect(input.draftId, input);
      if (!preview.ok) return notSent(preview.reason, preview.message);
      const view = preview.draft;
      if (view.contentHash !== input.contentHash) return notSent("changed", "草稿内容和上次确认的版本不同，请重新确认。");
      const row = this.drafts.get(input.draftId);
      const to = unique([...view.to, ...view.cc, ...view.bcc], new Set()).map(a => a.address);
      if (!validAddress(view.from.address) || !to.length || !to.every(address => validAddress(address)))
        return notSent("address", "草稿中的发件人或收件人地址有误，请先修改。");
      const account = this.context.account(row.account);
      const raw = forDelivery(Buffer.from(row.raw), this.context.now());
      if (!this.drafts.beginSend(row, raw, this.context.now())) return notSent("sending", "这份草稿正在处理，请稍后再试。");
      const result = await smtpSend(account, this.context.timing, raw, view.from.address, to, this.abort.signal);
      this.drafts.finishSend(row.id, result, this.context.now());
      if (result.status === "failed") {
        const { reason, message, containsExternal } = result;
        return { status: "not-sent", reason, message, ...(containsExternal ? { containsExternal } : {}) };
      }
      const offsets = result.status === "sent" ? this.context.timing.sentCheckMs : this.context.timing.unknownCheckMs;
      if (result.status === "unknown" || account.saveSent === "auto") {
        this.drafts.db.prepare("UPDATE deliveries SET next_at=? WHERE draft=?").run(this.context.now() + (offsets[0] ?? 0), row.id);
      }
      try { await this.deliveries.process(row.id, account); }
      catch { this.context.warn("发送结果已记录，稍后会继续核对服务器。"); }
      if (this.drafts.get(row.id).state === "sent") return this.drafts.outcome(row.id);
      return { status: "unknown", message: "投递结果不明。会查找已发送邮件，草稿会保留。" };
    }, () => {
      const blocked = this.blocked(input.draftId);
      if (blocked) return notSent(blocked.reason, blocked.message);
    });
  }

  kick(): void {
    if (this.stopped || this.maintenance) return;
    this.maintenance = this.maintain().catch(() => this.context.warn("暂时无法处理草稿或已发送邮件。"))
      .finally(() => { this.maintenance = undefined; });
  }

  private async maintain(): Promise<void> {
    const upcoming = this.drafts.db.prepare("SELECT draft FROM deliveries WHERE next_at<=? ORDER BY next_at").all(this.context.now());
    for (const { draft } of upcoming) {
      if (this.stopped) return;
      const id = String(draft);
      await this.exclusive(id, () => {}, async () => {
        try {
          const row = this.drafts.get(id);
          await this.deliveries.process(id, this.context.account(row.account));
        } catch { this.context.warn("暂时无法核对一份发送记录。"); }
      });
    }
    for (const { id } of this.drafts.db.prepare("SELECT id FROM draft_uploads ORDER BY created").all()) {
      if (this.stopped) return;
      await this.exclusive(String(id), () => {}, async () => {
        if (!this.drafts.upload(String(id))) return;
        try { await this.upload(String(id)); }
        catch { this.context.warn("暂时无法确认一份服务器草稿。"); }
      });
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.abort.abort();
    clearInterval(this.timer);
    await Promise.allSettled([...this.operations, this.maintenance]);
  }
}
