import { Buffer } from "node:buffer";
import { folders } from "./protocol.ts";
import { removeDraft, sentMessage, type DraftContext } from "./draft-remote.ts";
import type { DraftStore } from "./draft-store.ts";
import type { Account } from "./config.ts";

export class Deliveries {
  private readonly drafts: DraftStore;
  private readonly context: DraftContext;
  constructor(drafts: DraftStore, context: DraftContext) { this.drafts = drafts; this.context = context; }

  async process(id: string, account: Account, forceUnknown = false): Promise<void> {
    let job = this.drafts.delivery(id);
    if (!job) return;
    const { now, timing, imap } = this.context;
    const db = this.drafts.db;
    if (job.kind === "sending") {
      this.drafts.finishSend(id, { status: "unknown" }, now());
      job = this.drafts.delivery(id)!;
    }
    const row = this.drafts.get(id);
    const current = job;
    if (current.kind === "unknown") {
      if (!forceUnknown && (current.next_at === null || current.next_at > now())) return;
      let result: "found" | "missing" | "error";
      try {
        const found = await imap(account, async client => {
          const { sent } = await folders(client, account);
          return sent ? sentMessage(client, sent, current.message_id) : false;
        });
        result = found ? "found" : "missing";
      } catch { result = "error"; }
      if (result === "found") {
        this.drafts.store.transaction(() => {
          this.drafts.state(id, "sent");
          db.prepare("UPDATE deliveries SET kind='sent',save_state='server',next_at=? WHERE draft=?").run(now(), id);
        });
        await this.process(id, account);
      } else {
        if (!forceUnknown) {
          const step = current.step + 1;
          const next = timing.unknownCheckMs[step];
          db.prepare("UPDATE deliveries SET step=?,next_at=? WHERE draft=?")
            .run(step, next === undefined ? null : current.started + next, id);
        }
        if (forceUnknown && result === "error") throw new Error("暂时无法检查已发送文件夹。");
      }
      return;
    }
    if (current.next_at === null || current.next_at > now()) return;
    let save = current.save_state;
    let removed = !!current.removed;
    let cleanup = !!current.cleanup_done || !row.folder;
    let step = current.step;
    let next: number | null = null;
    if (save === "pending" && account.saveSent === "never") save = "no";
    if (!cleanup || save === "pending") {
      try {
        await imap(account, async client => {
          if (!cleanup) {
            try { removed = await removeDraft(client, row, account); cleanup = true; }
            catch { this.context.warn("邮件已发送，稍后重试清理草稿。"); }
          }
          if (save !== "pending") return;
          const { sent } = await folders(client, account);
          if (!sent) { save = "no"; return; }
          if (account.saveSent === "auto" || current.append_attempted) {
            if (await sentMessage(client, sent, current.message_id)) {
              save = current.append_attempted ? "pa" : "server";
              return;
            }
          }
          const upcoming = account.saveSent === "auto" && !current.append_attempted ? timing.sentCheckMs[step + 1] : undefined;
          if (upcoming !== undefined) { step++; next = current.started + upcoming; return; }
          db.prepare("UPDATE deliveries SET append_attempted=1 WHERE draft=?").run(id);
          const appended = await client.append(sent, Buffer.from(current.raw), ["\\Seen"]);
          if (!appended) throw new Error("服务器未确认存入已发送文件夹。");
          save = "pa";
        });
      } catch {
        this.context.warn("邮件已发送，稍后重试已发送文件夹或草稿箱的收尾。");
      }
    }
    if ((!cleanup || save === "pending") && next === null) next = now() + timing.outboxRetryMs;
    db.prepare("UPDATE deliveries SET step=?,next_at=?,save_state=?,removed=?,cleanup_done=? WHERE draft=?")
      .run(step, next, save, Number(removed), Number(cleanup), id);
  }
}
