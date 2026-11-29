import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createInterface } from "node:readline/promises";
import { createMailService, DraftChangedError, type AccountStatus } from "@pa-mail/core";
import { dataDirectory, loadConfig, loginHelp, privateDirectory, readPrivateJson, validAddress, validId, writePrivateJson, type Provider } from "@pa-mail/core/config";
import { describeDraft, sendDraft, showMessage } from "./mail-commands.ts";

const providers = ["gmail", "qq", "163", "custom"] as const;
const labels: Record<AccountStatus["state"], string> = {
  connected: "已连接", connecting: "连接中", reconnecting: "等待重连", "needs-login": "需要换授权码", "needs-config": "配置待补全",
  disabled: "已停用", stopped: "未运行", standby: "另一进程正在收信",
};
const usage = `pa-mail [--data-dir 路径] <命令>

  add <gmail|qq|163|custom>   添加账号
  login <id>                 更新授权码
  list / status              查看账号配置或本地收信状态
  check [id]                 检查 IMAP、SMTP 和邮件文件夹
  folders <id>               列出服务器文件夹
  search <词>                搜索本地邮件
  show <mail:编号|thread:编号>  读取本地邮件或会话
  draft                      创建或改写草稿
  drafts                     列出草稿
  send <draft:编号>           在终端查看并确认发送
  run                        持续收信
  remove <id>                移除账号配置，保留本地存档

add 可以用 --id、--address、--owner、--name、--user、--proxy 和 --drafts。
custom 可以设置 --imap-host、--imap-port、--imap-security、--smtp-host、--smtp-port、--smtp-security。
add 和 login 用 --password-stdin 从标准输入读授权码。list、status、check、search 支持 --json。

draft 可用 --reply-to mail:编号、--reply-all、--account、--subject 和 --no-quote。
--to、--cc、--bcc 可重复。正文用 --body 或 --body-stdin，改写用 --draft draft:编号。
send 需要在终端输入「发送」。使用 --resend-unknown 时需要再次确认。`;

const write = (message: string) => process.stdout.write(message.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "") + "\n");
const asJson = (value: unknown) => process.stdout.write(JSON.stringify(value, null, 2) + "\n");

async function ask(label: string, fallback?: string): Promise<string> {
  if (!process.stdin.isTTY) throw new Error(`请用参数提供${label}。`);
  const line = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const value = (await line.question(`${label}${fallback ? ` [${fallback}]` : ""}：`)).trim();
    return value || fallback || "";
  } finally { line.close(); }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

async function password(fromStdin: boolean): Promise<string> {
  if (fromStdin) {
    const value = (await readStdin()).replace(/\r?\n$/, "");
    if (!value || /[\r\n]/.test(value)) throw new Error("请从标准输入提供一行授权码。");
    return value;
  }
  const input = process.stdin;
  if (!input.isTTY) throw new Error("请使用 --password-stdin 提供授权码。");
  process.stderr.write("授权码（输入不回显）：");
  const wasRaw = input.isRaw;
  input.setRawMode(true);
  try {
    return await new Promise<string>((resolvePassword, reject) => {
      let value = "";
      const onData = (chunk: Buffer) => {
        for (const key of chunk.toString("utf8")) {
          if (key === "\r" || key === "\n" || key === "\x03" || key === "\x04") {
            input.off("data", onData);
            if (key === "\x03" || key === "\x04") reject(new Error("已取消输入。"));
            else if (!value) reject(new Error("授权码不能为空。"));
            else resolvePassword(value);
            return;
          }
          if (key === "\x7f" || key === "\b") value = [...value].slice(0, -1).join("");
          else if (key >= " ") value += key;
        }
      };
      input.on("data", onData);
      input.resume();
    });
  } finally {
    input.setRawMode(wasRaw);
    input.pause();
    process.stderr.write("\n");
  }
}

export async function main(args: string[]): Promise<number> {
  const parse = () => parseArgs({ args, allowPositionals: true, options });
  let parsed: ReturnType<typeof parse>;
  try { parsed = parse(); }
  catch { throw new Error("命令参数有误。运行 pa-mail --help 查看用法，授权码请用交互输入或 --password-stdin。"); }
  const { values, positionals: [command, arg, ...rest] } = parsed;
  if (!command || values.help) { write(usage); return 0; }
  if (command === "send" && (!process.stdin.isTTY || !process.stdout.isTTY)) {
    throw new Error("发送邮件需要在交互式终端中查看草稿并确认。");
  }
  const dir = values["data-dir"] ? resolve(values["data-dir"]) : dataDirectory();
  privateDirectory(dir);
  const configPath = join(dir, "config.json"), secretsPath = join(dir, "secrets.json");
  const requiredId = () => {
    if (!arg || !validId.test(arg)) throw new Error("请提供有效的邮箱账号 ID。");
    return arg;
  };
  if (command === "add" || command === "login" || command === "remove") {
    const config = readPrivateJson(configPath);
    const secrets = readPrivateJson(secretsPath);
    const accounts = (Array.isArray(config.accounts) ? config.accounts : []) as Array<Record<string, unknown>>;
    if (command === "add") {
      if (!providers.includes(arg as Provider)) throw new Error("请指定 gmail、qq、163 或 custom。");
      const provider = arg as Provider;
      const address = values.address ?? await ask("邮箱地址");
      if (!validAddress(address)) throw new Error("邮箱地址格式有误。");
      const guessed = provider === "custom" ? address.split("@")[0].toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+/, "").slice(0, 32) || "mail" : provider;
      const id = values.id ?? (process.stdin.isTTY && !values["password-stdin"] ? await ask("账号 ID", guessed) : guessed);
      if (!validId.test(id)) throw new Error("账号 ID 需要以小写字母或数字开头，最多 32 位，只用小写字母、数字和连字符。");
      if (accounts.some(account => account?.id === id)) throw new Error(`账号 ${id} 已存在，请换一个 ID。`);
      const owner = values.owner ?? (process.stdin.isTTY && !values["password-stdin"] ? await ask("邮箱归属（user 或 pa）", "user") : "user");
      if (owner !== "user" && owner !== "pa") throw new Error("邮箱归属只能填 user 或 pa。");
      const endpoint = async (kind: "imap" | "smtp") => {
        const host = values[`${kind}-host`] ?? (provider === "custom" ? await ask(`${kind.toUpperCase()} 主机`) : undefined);
        if (provider === "custom" && !host) throw new Error(`请填写 ${kind.toUpperCase()} 主机。`);
        const rawPort = values[`${kind}-port`], security = values[`${kind}-security`];
        const port = rawPort === undefined ? undefined : Number(rawPort);
        if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new Error(`${kind.toUpperCase()} 端口格式有误。`);
        if (security && !["tls", "starttls", "none"].includes(security)) throw new Error("连接加密方式可填 tls、starttls 或 none。");
        return host || port || security ? { host, port, security } : undefined;
      };
      const [imap, smtp] = [await endpoint("imap"), await endpoint("smtp")];
      process.stderr.write(loginHelp(provider, id) + "\n");
      const code = await password(!!values["password-stdin"]);
      writePrivateJson(secretsPath, { ...secrets, [id]: code });
      const added = { id, owner, provider, address, name: values.name, user: values.user, enabled: true, imap, smtp, proxy: values.proxy,
        folders: values.drafts || values.sent ? { drafts: values.drafts, sent: values.sent } : undefined };
      writePrivateJson(configPath, { ...config, accounts: [...accounts, added] });
      write(`已添加 ${id}（${address}）。先运行 pa-mail check ${id} 检查连接，再运行 pa-mail run 收信。`);
    } else {
      const id = requiredId();
      const account = accounts.find(a => a?.id === id);
      if (!account) throw new Error(`找不到邮箱账号 ${id}。`);
      if (command === "login") {
        const provider = providers.includes(account.provider as Provider) ? account.provider as Provider : "custom";
        process.stderr.write(loginHelp(provider, id) + "\n");
        writePrivateJson(secretsPath, { ...secrets, [id]: await password(!!values["password-stdin"]) });
        write(`已更新 ${id} 的授权码。可运行 pa-mail check ${id} 检查连接。`);
      } else {
        writePrivateJson(configPath, { ...config, accounts: accounts.filter(a => a?.id !== id) });
        delete secrets[id];
        writePrivateJson(secretsPath, secrets);
        write(`已移除账号 ${id}，本地邮件存档已保留。`);
      }
    }
    return 0;
  }

  const service = createMailService({ dataDir: dir, mode: command === "run" ? "daemon" : "client",
    logger: { info: message => process.stderr.write(message + "\n"), warn: message => process.stderr.write(message + "\n"), error: message => process.stderr.write(message + "\n") } });
  try {
    await service.start();
    switch (command) {
      case "list": {
        const rows = loadConfig(dir).accounts.map(a => ({ id: a.id, address: a.address, owner: a.owner, provider: a.provider, enabled: a.enabled, detail: a.issue }));
        if (values.json) asJson(rows);
        else if (!rows.length) write("还没有配置邮箱。运行 pa-mail add 添加。");
        else for (const a of rows) write(`${a.id}  ${a.address}  ${a.provider}  ${a.owner === "pa" ? "PA 邮箱" : "主人邮箱"}${a.enabled ? "" : "  已停用"}${a.detail ? `  ${a.detail}` : ""}`);
        break;
      }
      case "status": {
        const rows = service.status();
        if (values.json) asJson(rows);
        else if (!rows.length) write("还没有配置邮箱。");
        else for (const a of rows) write(`${a.id}  ${a.address}  ${labels[a.state]}${a.backfilling ? "（正在回填）" : ""}  ${a.mailCount} 封存档  ${a.pendingEvents} 条待发事件${a.lastSyncAt ? `  上次同步 ${a.lastSyncAt}` : ""}${a.detail ? `  ${a.detail}` : ""}`);
        break;
      }
      case "check": {
        const ids = arg ? [requiredId()] : service.status().map(a => a.id);
        const rows = await Promise.all(ids.map(async id => ({ id, ...await service.checkAccount(id) })));
        if (values.json) asJson(rows);
        else if (!rows.length) write("还没有配置邮箱。");
        else for (const a of rows) {
          write(`${a.id}：${a.imap.detail} ${a.smtp.detail}`);
          if (a.imap.ok) write(`  ${a.idle ? "支持 IDLE 推送" : "用轮询"}，草稿箱 ${a.drafts ?? "未识别"}，已发送 ${a.sent ?? "未识别"}。`);
        }
        return rows.some(a => !a.imap.ok || !a.smtp.ok) ? 1 : 0;
      }
      case "folders":
        for (const f of await service.listFolders(requiredId())) write(f.specialUse ? `${f.path}  ${f.specialUse}` : f.path);
        break;
      case "search": {
        const text = [arg, ...rest].filter(Boolean).join(" ");
        if (!text) throw new Error("请提供搜索词。");
        const rows = service.search({ text, account: values.account });
        if (values.json) asJson(rows);
        else if (!rows.length) write("没有找到匹配的邮件。");
        else for (const row of rows) write(`${row.id}  ${row.date.slice(0, 10)}  ${row.from.name || row.from.address}  ${row.subject}\n  ${row.excerpt}`);
        break;
      }
      case "show": {
        if (!arg) throw new Error("请提供邮件编号或会话编号，例如 mail:1 或 thread:1。");
        write(service.read({ id: arg }).messages.map(showMessage).join("\n\n"));
        break;
      }
      case "draft": {
        if (arg) throw new Error("请用参数指定草稿内容，改写已有草稿用 --draft draft:编号。");
        if ((values.body !== undefined) === !!values["body-stdin"]) throw new Error("请用 --body 或 --body-stdin 提供正文，二选一。");
        try {
          const draft = await service.draft({
            draftId: values.draft, replyTo: values["reply-to"], replyAll: values["reply-all"],
            account: values.account, to: values.to, cc: values.cc, bcc: values.bcc,
            subject: values.subject, body: values.body ?? await readStdin(),
            quote: values["no-quote"] ? false : undefined,
          });
          const location = draft.folder ? `${draft.from.address} 的草稿箱「${draft.folder}」` : `${draft.from.address} 的本地草稿`;
          write(`草稿 ${draft.draftId}（第 ${draft.revision} 版）已保存到${location}。`);
        } catch (error) {
          if (!(error instanceof DraftChangedError)) throw error;
          write(error.message);
          write(describeDraft(error.draft));
          return 1;
        }
        break;
      }
      case "send":
        if (!arg || rest.length) throw new Error("请提供一个草稿编号，例如 draft:3。");
        return await sendDraft(service, arg, !!values["resend-unknown"], write);
      case "drafts": {
        const drafts = service.listDrafts();
        const states = { draft: "草稿", sending: "发送中", sent: "已发送", unknown: "结果不明", failed: "发送失败", gone: "已找不到", "sent-elsewhere": "已在别处发送" };
        if (!drafts.length) write("没有草稿。");
        else for (const draft of drafts) write(`${draft.draftId}  ${draft.account}  第 ${draft.revision} 版  ${states[draft.state]}  ${draft.subject || "无主题"}`);
        break;
      }
      case "run":
        write("邮件服务已启动。按 Ctrl+C 停止。");
        await new Promise<void>(done => {
          const stop = () => { process.off("SIGINT", stop); process.off("SIGTERM", stop); done(); };
          process.on("SIGINT", stop);
          process.on("SIGTERM", stop);
        });
        break;
      default: throw new Error("找不到这个命令。运行 pa-mail --help 查看用法。");
    }
    return 0;
  } finally { await service.stop(); }
}

const options = {
  "data-dir": { type: "string" }, help: { type: "boolean", short: "h" }, json: { type: "boolean" },
  id: { type: "string" }, account: { type: "string" }, address: { type: "string" }, owner: { type: "string" },
  name: { type: "string" }, user: { type: "string" }, proxy: { type: "string" }, drafts: { type: "string" }, sent: { type: "string" },
  "imap-host": { type: "string" }, "imap-port": { type: "string" }, "imap-security": { type: "string" },
  "smtp-host": { type: "string" }, "smtp-port": { type: "string" }, "smtp-security": { type: "string" },
  "password-stdin": { type: "boolean" },
  "reply-to": { type: "string" }, "reply-all": { type: "boolean" }, draft: { type: "string" },
  to: { type: "string", multiple: true }, cc: { type: "string", multiple: true }, bcc: { type: "string", multiple: true },
  subject: { type: "string" }, body: { type: "string" }, "body-stdin": { type: "boolean" },
  "no-quote": { type: "boolean" }, "resend-unknown": { type: "boolean" },
} as const;
