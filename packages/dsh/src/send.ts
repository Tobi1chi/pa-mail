import type { Context } from "@deepseek-ai/cordis";
import { defineTool, type ToolExecution } from "@deepseek-ai/dsh-tools";
import type { SendInput, SendPreview } from "@pa-mail/core";
import { changedDraft, draftDetails, external, mailDescription, textOutput, toolError } from "./presentation.ts";
import type { MailAccess } from "./tools.ts";

interface Approval {
  exec: ToolExecution;
  proof: SendInput;
  signal: AbortSignal;
  abort: () => void;
}
const callKey = (exec: ToolExecution) => JSON.stringify([exec.agent?.session.id, exec.callId]);

export function registerSend(ctx: Context, access: MailAccess): () => void {
  const pending = new Map<string, Approval>();
  const seen = new Set<string>();
  function take(exec: ToolExecution): Approval | undefined {
    const key = callKey(exec);
    const entry = pending.get(key);
    if (entry?.exec !== exec) return;
    pending.delete(key);
    entry.signal.removeEventListener("abort", entry.abort);
    return entry;
  }

  ctx.on("tools/pre-execute", async (exec, next) => {
    const downstream = await next();
    if (exec.name !== "mail_send" || downstream.kind === "deny" || downstream.kind === "cancel") return downstream;
    if (exec.signal.aborted) return { kind: "cancel" };
    const mail = access();
    if (typeof mail === "string") return { kind: "deny", reason: mail };
    const gateway = ctx.get("paImGateway" as never) as { requiresApproval?(action: "externalMail"): boolean } | undefined;
    const args = exec.arguments as { draft_id: string; revision?: number; resend_unknown?: boolean };
    const ask = args.resend_unknown || gateway?.requiresApproval?.("externalMail") !== false;
    if (!exec.agent || (ask && !ctx.get("approval"))) return { kind: "deny", reason: "当前会话没有可用的审批渠道，请在支持审批的会话里确认发送。" };
    const key = callKey(exec);
    if (seen.has(key)) return { kind: "deny", reason: "这个发送调用编号已经使用过，请发起新的确认。" };
    let preview: SendPreview;
    try { preview = await mail.prepareSend(args.draft_id, { revision: args.revision, resendUnknown: args.resend_unknown }); }
    catch (error) {
      return { kind: "deny", reason: await toolError(ctx, exec, error, "暂时无法核对草稿，请稍后再试。") };
    }
    if (exec.signal.aborted) return { kind: "cancel" };
    if (!preview.ok) {
      const update = preview.reason === "changed" && preview.draft ? "\n" + await changedDraft(ctx, exec, preview.draft) : "";
      return { kind: "deny", reason: preview.message + update };
    }
    if (ask && !ctx.get("approval")) return { kind: "deny", reason: "审批渠道已断开，请重新发起确认。" };
    if (seen.has(key)) return { kind: "deny", reason: "这个发送调用编号已经使用过，请发起新的确认。" };
    const { draft, warning } = preview;
    const zh = `是否发送草稿 ${draft.draftId} 第 ${draft.revision} 版？\n${draftDetails(draft)}${warning ? "\n\n" + warning : ""}`;
    const en = `Send draft ${draft.draftId}, revision ${draft.revision}?\n${draftDetails(draft, true)}${warning
      ? "\n\nThe previous attempt may have been delivered. Sending again could deliver a second copy." : ""}`;
    const abort = () => { take(exec); };
    pending.set(key, { exec, proof: { draftId: draft.draftId, revision: draft.revision, contentHash: draft.contentHash,
      resendUnknown: args.resend_unknown }, signal: exec.signal, abort });
    seen.add(key);
    if (seen.size > 2048) seen.delete(seen.values().next().value!);
    exec.signal.addEventListener("abort", abort, { once: true });
    return ask ? { kind: "ask", reason: zh, displayReason: { zh, en } } : downstream;
  });
  ctx.on("tools/post-execute", (exec, result, next) => {
    if (exec.name === "mail_send" && pending.get(callKey(exec))?.exec === exec &&
      result.isError && result.error.info?.code === "APPROVAL_UNAVAILABLE") {
      // DSH can echo ask.reason in its error if approval disappears after pre-execute.
      return Promise.resolve({ kind: "block", info: result.error.info,
        feedback: [{ type: "text", text: "审批渠道已断开，邮件未发出。请重新发起确认。" }] });
    }
    return next();
  });
  ctx.on("tools/result", exec => {
    if (exec.name === "mail_send") take(exec);
    return undefined;
  });

  const send = defineTool({
    name: "mail_send",
    description: `请求用户批准，再发送该调用确认的草稿版本。发送结果不明时先询问用户，只有用户明确同意才可再次尝试。${mailDescription}`,
    parameters: {
      draft_id: { type: "string", required: true, description: "已有草稿的 draft:编号" },
      revision: { type: "integer", description: "要确认的草稿版本号，省略时检查当前版本" },
      resend_unknown: { type: "boolean", description: "仅在用户明确接受重复投递风险时设为 true" },
    },
    output: textOutput,
    async execute(_args, exec) {
      const approved = take(exec);
      if (!approved) throw new Error("这次调用没有获得发送批准，请重新发起确认。");
      exec.signal.throwIfAborted();
      const mail = access();
      if (typeof mail === "string") return mail;
      const result = await mail.send(approved.proof).catch(async error => {
        throw new Error(await toolError(ctx, exec, error, "暂时无法确认发送结果，请先查看草稿状态。"));
      });
      if (result.status === "unknown") return "发送结果不确定。请先告诉用户并询问决定，不要自行重发。";
      if (result.status === "not-sent") return "没发出。\n" + (result.containsExternal ? await external(ctx, exec, result.message) : result.message);
      const rejected = result.rejected.length ? "\n" + await external(ctx, exec, `服务器拒绝了这些收件人：${result.rejected.join("、")}。请勿整封重发。`) : "";
      return "邮件已发出。" + rejected + (result.savedToSent === "pending" ? "\n已发送文件夹仍在核对。" : "");
    },
  });
  ctx.tools.register(Object.assign(send, { effect: "external_write" as const }));
  return () => {
    for (const entry of pending.values()) entry.signal.removeEventListener("abort", entry.abort);
    pending.clear();
    seen.clear();
  };
}
