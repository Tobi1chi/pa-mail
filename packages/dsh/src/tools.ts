import type { Context } from "@deepseek-ai/cordis";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { DraftChangedError, type AccountStatus, type MailService } from "@pa-mail/core";
import { address, addressList, changedDraft, draftDetails, draftLocation, external, localTime, mailDescription, textOutput, toolError } from "./presentation.ts";

export type MailAccess = () => MailService | string;
const states: Record<AccountStatus["state"], string> = {
  connected: "已连接", connecting: "连接中", reconnecting: "重连中", "needs-login": "授权码失效", "needs-config": "配置待补全",
  disabled: "已停用", stopped: "未运行", standby: "由另一进程同步",
};

export function registerMailTools(ctx: Context, access: MailAccess): void {
  const search = defineTool({
    name: "mail_search",
    description: `搜索本地邮件存档。可按账号、人、关键词、日期和是否已回复查询。${mailDescription}`,
    parameters: {
      text: { type: "string", description: "搜索词，多个词以空格分隔" },
      account: { type: "string", description: "邮箱账号 ID" },
      from: { type: "string", description: "发件人" },
      to: { type: "string", description: "收件人" },
      person: { type: "string", description: "发件人或收件人" },
      since: { type: "string", description: "从何时起，YYYY-MM-DD 或 ISO 时间" },
      until: { type: "string", description: "到何时为止，YYYY-MM-DD 或 ISO 时间" },
      folder: { type: "string", enum: ["inbox", "sent"], description: "收件箱或已发送" },
      unreplied_only: { type: "boolean", description: "仅列出尚未回复的邮件" },
      limit: { type: "integer", description: "返回条数，默认 20，最多 100" },
      offset: { type: "integer", description: "跳过前面的条数，从 0 开始" },
    },
    output: textOutput,
    async execute({ unreplied_only, ...query }, exec) {
      const mail = access();
      if (typeof mail === "string") return mail;
      const accounts = mail.status();
      const status = accounts.map(a => `${a.id} <${a.address}> ${states[a.state]}${a.backfilling ? "，正在回填" : ""}`).join("；");
      const incomplete = accounts.some(a => a.state === "needs-login" || a.backfilling);
      const top = `邮箱：${status}。${incomplete ? "搜索结果可能不全。" : ""}`;
      let rows: ReturnType<MailService["search"]>;
      try { rows = mail.search({ ...query, unrepliedOnly: unreplied_only }); }
      catch (error) { throw new Error(await toolError(ctx, exec, error, "暂时无法搜索邮件，请稍后再试。")); }
      if (!rows.length) return top + "\n没有找到匹配的邮件。";
      const entries = rows.map(row => [
        `${row.id}  ${row.threadId}  ${localTime(row.date)}`,
        `${address(row.from)} → ${addressList(row.to) || "（无）"}`,
        `主题：${row.subject || "（无）"}`, `摘录：${row.excerpt}`,
        `附件：${row.hasAttachments ? "有" : "无"}，${row.replied ? "已回复" : "未回复"}`,
      ].join("\n")).join("\n\n");
      return top + "\n" + await external(ctx, exec, entries);
    },
  });
  ctx.tools.register(Object.assign(search, { effect: "read" as const }));

  const read = defineTool({
    name: "mail_read",
    description: `读取一封邮件或一个邮件线索。指定附件序号时，按需下载该附件并返回本地路径。${mailDescription}`,
    parameters: {
      id: { type: "string", required: true, description: "mail:编号 或 thread:编号。下载附件时必须是 mail:编号" },
      offset: { type: "integer", description: "正文从第几个字符开始，默认 0" },
      max_chars: { type: "integer", description: "每封邮件最多读取的字符数，默认 20000" },
      attachment: { type: "integer", description: "从 0 开始的附件序号" },
    },
    output: textOutput,
    async execute({ id, offset, max_chars, attachment }, exec) {
      const mail = access();
      if (typeof mail === "string") return mail;
      let result: ReturnType<MailService["read"]>;
      try {
        if (attachment !== undefined) {
          const file = await mail.fetchAttachment(id, attachment);
          return external(ctx, exec, `附件 ${attachment}：${file.name}（${file.mime}，${file.size} 字节）\n本地路径：${file.path}`);
        }
        result = mail.read({ id, offset, maxChars: max_chars });
      } catch (error) {
        throw new Error(await toolError(ctx, exec, error, "暂时无法读取邮件或附件，请稍后再试。"));
      }
      const entries = result.messages.map(row => [
        `${row.id}  ${localTime(row.date)}`, `发件人：${address(row.from)}`, `收件人：${addressList(row.to)}`,
        `抄送：${addressList(row.cc) || "（无）"}`, `回复地址：${addressList(row.replyTo) || "（无）"}`,
        `主题：${row.subject || "（无）"}`, ...row.attachments.map(a => `附件 ${a.index}：${a.name}（${a.mime}，${a.size} 字节）`),
        "", row.text, ...(row.parseError ? [row.parseError] : []),
        ...(row.nextOffset !== undefined ? [`还有正文，继续读取时用 offset=${row.nextOffset}。`] : []),
        ...(row.truncated ? ["服务器正文已按限长归档。"] : []),
      ].join("\n"));
      const content = await external(ctx, exec, entries.join("\n\n"));
      const notes = result.messages.flatMap(({ id, owner }) => {
        if (!owner) return [];
        return owner.verified ? [`${id} 主人写的（已验证）\n${owner.text || owner.how}`]
          : [`${id} 发件地址是主人，但没通过验证：${owner.how}`];
      });
      return [`${result.threadId}（邮箱 ${result.account}）`, ...notes, content].join("\n\n");
    },
  });
  ctx.tools.register(Object.assign(read, { effect: "read" as const }));

  const draft = defineTool({
    name: "mail_draft",
    description: `创建或改写草稿。存到邮箱草稿箱后，用户可在自己的邮件 App 里看到和修改。要发送时请调用 mail_send。${mailDescription}`,
    parameters: {
      draft_id: { type: "string", description: "改写时填写现有草稿编号" },
      account: { type: "string", description: "邮箱账号 ID。新信需填，回复时默认用原账号" },
      reply_to: { type: "string", description: "要回复的 mail:编号" },
      reply_all: { type: "boolean", description: "是否回复所有人" },
      to: { type: "array", items: { type: "string" }, description: "收件人，可带显示名" },
      cc: { type: "array", items: { type: "string" }, description: "抄送，可带显示名" },
      bcc: { type: "array", items: { type: "string" }, description: "密送，可带显示名" },
      subject: { type: "string", description: "邮件主题" },
      body: { type: "string", required: true, description: "草稿纯文本正文" },
      quote: { type: "boolean", description: "是否引用原信，改写时默认沿用上次选择" },
    },
    output: textOutput,
    async execute({ draft_id, reply_to, reply_all, ...input }, exec) {
      const mail = access();
      if (typeof mail === "string") return mail;
      try {
        const saved = await mail.draft({ ...input, draftId: draft_id, replyTo: reply_to, replyAll: reply_all });
        const content = await external(ctx, exec, `位置：${draftLocation(saved)}\n${draftDetails(saved)}`);
        return `草稿 ${saved.draftId}，revision ${saved.revision}。\n${content}\n${saved.folder
          ? "用户可在自己的邮件 App 里看到和修改这份草稿。"
          : "草稿已保存在本地。"} 请用 mail_send 请求发送确认。`;
      } catch (error) {
        if (error instanceof DraftChangedError) return error.message + "\n" + await changedDraft(ctx, exec, error.draft);
        return toolError(ctx, exec, error, "保存草稿失败，请稍后再试。");
      }
    },
  });
  ctx.tools.register(Object.assign(draft, { effect: "reversible" as const }));
}
