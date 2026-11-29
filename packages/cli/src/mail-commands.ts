import { createInterface } from "node:readline/promises";
import type { Addr, DraftView, MailService, MailView } from "@pa-mail/core";

const singleLine = (value: string) => value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ");
const address = (value: Addr) => singleLine(value.name ? `${value.name} <${value.address}>` : value.address);
const addresses = (values: Addr[]) => values.map(address).join("、") || "（无）";
const attachments = (values: Array<{ name: string; size: number }>) =>
  values.map(value => `${singleLine(value.name)}（${value.size} 字节）`).join("、") || "（无）";

export function describeDraft(draft: DraftView): string {
  return [
    `草稿 ${draft.draftId}（第 ${draft.revision} 版）`,
    `发件邮箱：${address(draft.from)}`,
    `收件人：${addresses(draft.to)}`,
    `抄送：${addresses(draft.cc)}`,
    `密送：${addresses(draft.bcc)}`,
    `主题：${singleLine(draft.subject) || "（无）"}`,
    `附件：${attachments(draft.attachments)}`,
    "正文：",
    draft.text,
  ].join("\n");
}

export function showMessage(mail: MailView): string {
  const owner = mail.owner;
  return [
    `${mail.id}  ${singleLine(mail.subject) || "无主题"}`,
    `发件人：${address(mail.from)}`, `时间：${mail.date}`,
    ...(owner ? [owner.verified ? `主人写的（已验证）：${owner.text || owner.how}`
      : `发件地址是主人，但没通过验证：${owner.how}`] : []),
    `附件：${attachments(mail.attachments)}`,
    "", mail.text,
    ...(mail.truncated || mail.nextOffset ? ["", "这次只显示了部分正文。"] : []),
  ].join("\n");
}

async function confirmSend(resendUnknown: boolean): Promise<boolean> {
  const line = createInterface({ input: process.stdin, output: process.stdout });
  const abort = new AbortController();
  line.once("close", () => abort.abort());
  const options = { signal: abort.signal };
  try {
    if (await line.question("请输入「发送」确认：", options) !== "发送") return false;
    return !resendUnknown ||
      await line.question("上次投递可能已成功。若仍要再次发送，请再输入「发送」：", options) === "发送";
  } catch (error) {
    if (abort.signal.aborted) return false;
    throw error;
  } finally { line.close(); }
}

export async function sendDraft(service: MailService, draftId: string, resendUnknown: boolean, write: (message: string) => void): Promise<number> {
  const showChanged = (draft: DraftView) => {
    write(describeDraft(draft));
    write("请检查新版，再重新运行发送命令。");
  };
  const preview = await service.prepareSend(draftId, { resendUnknown });
  if (!preview.ok) {
    write(preview.message);
    if (preview.reason === "changed" && preview.draft) showChanged(preview.draft);
    return 1;
  }
  write(describeDraft(preview.draft));
  if (preview.warning) write(preview.warning);
  if (!await confirmSend(resendUnknown)) {
    write("已取消，邮件未发送。");
    return 1;
  }
  const { revision, contentHash, folder } = preview.draft;
  const result = await service.send({ draftId, revision, contentHash, resendUnknown });
  switch (result.status) {
    case "not-sent":
      write(`邮件未发出。${result.message}`);
      if (result.reason === "changed" || result.reason === "stale-revision") showChanged(service.getDraft(draftId));
      return 1;
    case "unknown": write(`${result.message} 请先查看已发送邮件，确认后再决定是否重发。`); return 1;
    case "sent":
      write(result.message);
      if (result.rejected.length) write(`服务器拒绝了这些收件人：${result.rejected.map(singleLine).join("、")}。请勿整封重发。`);
      if (result.savedToSent === "pending") write("已发送文件夹仍在核对。pa-mail run 或 DSH 插件运行时会继续处理。");
      if (folder && !result.draftRemoved) write("服务器草稿箱中的原稿尚未确认移除。");
      return 0;
  }
}
