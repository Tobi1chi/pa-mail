import { ImapFlow, type FetchMessageObject } from "imapflow";
import nodemailer from "nodemailer";
import SMTPConnection from "nodemailer/lib/smtp-connection";
import type SMTPTransport from "nodemailer/lib/smtp-transport";
import { Readable } from "node:stream";
import { imapSocks, openSocks, retainSocksGreeting } from "./socks-proxy.ts";
import { loginHelp, type Account } from "./config.ts";
import type { Timing } from "./types.ts";

function socksProxy(proxy?: string): URL | undefined {
  return proxy && /^socks(?:4|5h?):/i.test(proxy)
    ? new URL(proxy.replace(/^socks5h:/i, "socks5:"))
    : undefined;
}

export function imapClient(account: Account, timing: Timing): ImapFlow {
  const { host, port, security } = account.imap;
  const socks = socksProxy(account.proxy);
  const tunnel = socks ? imapSocks(socks, host, port, timing.connectTimeoutMs) : undefined;
  const client = new ImapFlow({
    host, port, secure: security === "tls", doSTARTTLS: security === "starttls",
    auth: { user: account.user, pass: account.password }, proxy: tunnel ? undefined : account.proxy, transport: tunnel?.transport,
    clientInfo: { name: "pa-mail", version: "0.1.0", vendor: "pa-mail" },
    connectionTimeout: timing.connectTimeoutMs, greetingTimeout: timing.connectTimeoutMs,
    socketTimeout: timing.socketTimeoutMs, logger: false, disableAutoIdle: true,
  });
  if (!account.clientId) {
    // ImapFlow 2 issues ID internally whenever it is advertised.
    const commands = client as unknown as { run(command: string, ...args: unknown[]): Promise<unknown> };
    const run = commands.run.bind(client);
    commands.run = (command, ...args) => command === "ID" ? Promise.resolve(false) : run(command, ...args);
  }
  tunnel?.attach(client);
  client.on("error", () => {});
  return client;
}

export function sendError(error: unknown): { code?: string; responseCode?: number; command?: string; response?: string; rejected?: string[]; authenticationFailed?: boolean; serverResponseCode?: string; message?: string } {
  return error && typeof error === "object" ? error : {};
}

export function rejectedLogin(error: unknown): boolean {
  const e = sendError(error);
  const detail = `${e.serverResponseCode ?? ""} ${e.response ?? ""} ${e.message ?? ""}`;
  if (/UNAVAILABLE|SERVERBUG|LIMIT|TEMPFAIL|TRYLATER|temporar|unavailab|timeout|too (many|frequent)|rate.?limit|try (again|later)|频繁|稍后|系统繁忙/i.test(detail)) return false;
  return e.authenticationFailed === true;
}

export function mailConnectionIssue(protocol: "IMAP" | "SMTP", error: unknown): string {
  const e = sendError(error);
  if (rejectedLogin(error) || e.code === "EAUTH") return `${protocol} 登录被拒，请检查账号和授权码。`;
  if (e.code === "ETIMEDOUT" || /timeout/i.test(e.code ?? "")) return `${protocol} 连接超时，请检查网络或代理。`;
  return `${protocol} 暂时无法连接或完成操作，请检查服务器地址、网络和代理。`;
}

export interface Folders {
  drafts?: string;
  sent?: string;
  all: Array<{ path: string; specialUse?: string }>;
}
export async function folders(client: ImapFlow, account: Account): Promise<Folders> {
  const markers = ["\\Drafts", "\\Sent", "\\Trash", "\\Junk", "\\Archive", "\\All", "\\Flagged"];
  const all = (await client.list()).filter(f => !f.flags.has("\\Noselect") && !f.flags.has("\\NonExistent"))
    .map(f => {
      const flags = new Set([...f.flags].map(flag => flag.toLowerCase()));
      return { path: f.path, specialUse: markers.find(flag => flags.has(flag.toLowerCase())) ??
        (f.specialUseSource === "name" ? undefined : f.specialUse) };
    });
  return {
    all,
    drafts: account.folders.drafts === "local" ? undefined : account.folders.drafts ?? all.find(f => f.specialUse === "\\Drafts")?.path,
    sent: account.folders.sent ?? all.find(f => f.specialUse === "\\Sent")?.path,
  };
}

export async function headerSearch(client: ImapFlow, key: string, value: string): Promise<number[]> {
  const hits = await client.search({ header: { [key]: value } }, { uid: true });
  if (!hits) throw new Error("服务器未完成邮件搜索。");
  return hits;
}
export async function rawFetch(client: ImapFlow, uid: number): Promise<FetchMessageObject | false> {
  return client.fetchOne(String(uid), { source: true, flags: true, internalDate: true }, { uid: true, binary: false });
}

function smtpTransport(account: Account, timing: Timing): SMTPTransport {
  const { host, port, security } = account.smtp;
  const socks = socksProxy(account.proxy);
  const mailer = nodemailer.createTransport({
    host, port, secure: security === "tls", ignoreTLS: security === "none", requireTLS: security === "starttls",
    proxy: socks ? undefined : account.proxy, auth: { user: account.user, pass: account.password },
    logger: false, debug: false, forceAuth: true, connectionTimeout: timing.smtpTimeoutMs, greetingTimeout: timing.smtpTimeoutMs,
    socketTimeout: timing.smtpTimeoutMs, dnsTimeout: timing.smtpTimeoutMs, socketCloseTimeout: 0,
    getSocket: socks ? (_options, callback) => {
      void openSocks(socks, host, port, timing.smtpTimeoutMs).then(connection => {
        if (security !== "tls") retainSocksGreeting(connection);
        callback(null, { connection });
      }, callback);
    } : undefined,
  });
  const transport = mailer.transporter as SMTPTransport;
  if (typeof mailer.getSocket === "function") transport.getSocket = mailer.getSocket;
  return transport;
}

export async function verifySmtp(account: Account, timing: Timing): Promise<void> {
  const transport = smtpTransport(account, timing);
  await new Promise<void>((resolve, reject) => transport.verify(err => err ? reject(err) : resolve()));
}

type SmtpFailure = { status: "failed"; reason: "auth" | "recipients" | "content" | "network" | "smtp"; message: string; containsExternal?: true };

function smtpFailure(error: ReturnType<typeof sendError>, account: Account, to: string[]): SmtpFailure {
  const clean = (value: string) => value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").trim();
  const credentials = [account.password, Buffer.from(account.password).toString("base64"),
    Buffer.from(`\0${account.user}\0${account.password}`).toString("base64"),
    Buffer.from(`${account.user}\0${account.user}\0${account.password}`).toString("base64")];
  let response = clean(error.response ?? "");
  for (const secret of credentials.map(clean).filter(Boolean).sort((a, b) => b.length - a.length)) {
    response = response.replaceAll(secret, "[已隐藏]");
  }
  const detail = response ? `服务器回复：${[...response].slice(0, 320).join("")}。` : "";
  const failure = (reason: SmtpFailure["reason"], message: string): SmtpFailure => ({
    status: "failed", reason, message: message + detail, ...(detail || reason === "recipients" ? { containsExternal: true } : {}),
  });
  const command = error.command?.toUpperCase() ?? "";
  if (error.code === "EAUTH" || command.startsWith("AUTH")) {
    return failure("auth", `SMTP 登录被拒。${loginHelp(account.provider, account.id)}`);
  }
  if (command.startsWith("RCPT") && Number(error.responseCode) >= 400 || error.rejected?.length) {
    const rejected = error.rejected?.length ? error.rejected.filter(addr => to.includes(addr)) : to;
    return failure("recipients", `服务器拒绝了收件人 ${rejected.join("、")}。请核对地址后再试。`);
  }
  if (command === "DATA" && Number(error.responseCode) >= 400) {
    return failure("content", "服务器拒绝了邮件内容。请检查正文或附件后再试。");
  }
  if (!error.responseCode) return failure("network", "SMTP 连接中断或超时，邮件未送出。检查网络后可以重试。");
  return failure("smtp", "服务器拒绝了投递。请检查发件账号和服务器设置后再试。");
}

export async function smtpSend(
  account: Account, timing: Timing, raw: Buffer, from: string, to: string[], signal?: AbortSignal,
): Promise<{ status: "sent"; rejected: string[] } | { status: "unknown" } | SmtpFailure> {
  const transport = smtpTransport(account, timing);
  const started = Date.now();
  let connection: SMTPConnection | undefined;
  let transmitting = false;
  let stream: Readable | undefined;
  let cancel: (() => void) | undefined;
  try {
    const info = await new Promise<{ rejected: string[] }>((resolve, reject) => {
      cancel = () => {
        reject(signal?.reason);
        connection?.close();
      };
      if (signal?.aborted) { cancel(); return; }
      signal?.addEventListener("abort", cancel, { once: true });
      const options = { ...transport.options, connectStartedAt: started };
      transport.getSocket(options, (error, socket) => {
        if (signal?.aborted) { if (socket) socket.connection?.destroy(); return; }
        if (error) { reject(error); return; }
        const smtp = new SMTPConnection({
          ...transport.options, ...(socket || {}), connectionTimeout: Math.max(1, timing.smtpTimeoutMs - (Date.now() - started)),
        });
        connection = smtp;
        smtp.once("error", reject);
        smtp.once("end", () => reject(new Error("SMTP 连接已结束。")));
        smtp.connect(connectError => {
          if (connectError) { reject(connectError); return; }
          smtp.login({ user: account.user, pass: account.password }, loginError => {
            if (loginError) { reject(loginError); return; }
            // SMTPConnection pipes this stream only after the server accepts DATA.
            stream = new Readable({ read() { transmitting = true; this.push(raw); this.push(null); } });
            smtp.send({ from, to }, stream, (err, result) => {
              if (err) reject(err);
              else if (result) resolve(result);
              else reject(new Error("SMTP 未返回投递结果。"));
            });
          });
        });
      });
    });
    return { status: "sent", rejected: info.rejected };
  } catch (error) {
    const e = sendError(error);
    const explicit = e.command === "DATA" && Number(e.responseCode) >= 400 && Number(e.responseCode) < 600;
    return transmitting && !explicit ? { status: "unknown" } : smtpFailure(e, account, to);
  } finally {
    if (cancel) signal?.removeEventListener("abort", cancel);
    stream?.destroy();
    connection?.close();
  }
}
