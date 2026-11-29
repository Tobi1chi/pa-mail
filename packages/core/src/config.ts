import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

export type Provider = "gmail" | "qq" | "163" | "custom";
export type Endpoint = { host: string; port: number; security: "tls" | "starttls" | "none" };
export interface Account {
  id: string;
  provider: Provider;
  owner: "user" | "pa";
  address: string;
  name?: string;
  user: string;
  enabled: boolean;
  imap: Endpoint;
  smtp: Endpoint;
  proxy?: string;
  folders: { drafts?: string; sent?: string };
  syncSent: boolean;
  saveSent: "auto" | "always" | "never";
  pollSeconds: number;
  backfillDays: number;
  clientId: boolean;
  trustedAuthserv: string[];
  password: string;
  issue?: string;
}

const hosts = { gmail: "gmail.com", qq: "qq.com", "163": "163.com", custom: "" };
export const validId = /^[a-z0-9][a-z0-9-]{0,31}$/;
export function validAddress(address: string): boolean {
  const [local, domain, extra] = address.split("@");
  if (extra !== undefined || !local || !domain || /(?:^\.|\.$|\.\.)/.test(local)) return false;
  return /^[\p{L}\p{M}\p{N}!#$%&'*+/=?^_`{|}~.-]+$/u.test(local)
    && domain.split(".").every(label => /^[\p{L}\p{N}](?:[\p{L}\p{M}\p{N}-]*[\p{L}\p{N}])?$/u.test(label));
}

export function dataDirectory(): string {
  return join(process.env.PA_DATA_DIR || process.env.DSH_HOME || join(homedir(), ".dsh"), "pa-mail");
}

export function privateDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

export function writePrivateJson(path: string, value: unknown): void {
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  renameSync(temp, path);
}

export function readPrivateJson(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  chmodSync(path, 0o600);
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    throw new Error(`${path.endsWith("/secrets.json") ? "secrets.json" : "config.json"} 的 JSON 格式有误。`);
  }
  throw new Error("配置文件应是一个 JSON 对象。");
}

const object = (x: unknown): Record<string, unknown> => x && typeof x === "object" ? x as Record<string, unknown> : {};
const string = (x: unknown): string => typeof x === "string" ? x : "";
const strings = (x: unknown): string[] => Array.isArray(x) ? x.filter(v => typeof v === "string") : [];

export function loadConfig(dir: string): { accounts: Account[]; owners: Set<string>; stamp: string } {
  const config = readPrivateJson(join(dir, "config.json"));
  const secrets = readPrivateJson(join(dir, "secrets.json"));
  const raw: Record<string, unknown>[] = Array.isArray(config.accounts) ? config.accounts.map(object) : [];
  const ids = raw.map(a => string(a.id));
  const accounts = raw.map((a, i): Account => {
    const id = ids[i];
    const address = string(a.address);
    const knownProvider = Object.hasOwn(hosts, string(a.provider));
    const provider = knownProvider ? a.provider as Provider : "custom";
    const issues: string[] = [];
    const endpoint = (kind: "imap" | "smtp", port: number): Endpoint => {
      const e = object(a[kind]);
      const host = e.host === undefined ? (hosts[provider] ? `${kind}.${hosts[provider]}` : "") : string(e.host);
      const security = e.security ?? "tls";
      const configuredPort = e.port ?? port;
      if (!host || /\s/.test(host)) issues.push(`${kind}.host`);
      if (!Number.isInteger(configuredPort) || Number(configuredPort) < 1 || Number(configuredPort) > 65535) issues.push(`${kind}.port`);
      if (security !== "tls" && security !== "starttls" && security !== "none") issues.push(`${kind}.security`);
      return { host, port: Number(configuredPort), security: security as Endpoint["security"] };
    };
    if (!validId.test(id) || ids.indexOf(id) !== ids.lastIndexOf(id)) issues.push("id（格式或重复）");
    if (!knownProvider) issues.push("provider");
    if (a.owner !== "user" && a.owner !== "pa") issues.push("owner");
    if (!validAddress(address)) issues.push("address");
    if (a.enabled !== undefined && typeof a.enabled !== "boolean") issues.push("enabled");
    const password = Object.hasOwn(secrets, id) ? string(secrets[id]) : "";
    const imap = endpoint("imap", 993);
    const smtp = endpoint("smtp", 465);
    const proxy = string(a.proxy);
    if (proxy) {
      try {
        const url = new URL(proxy);
        if (!/^(socks5h?|socks4|https?):$/.test(url.protocol) || !url.hostname) issues.push("proxy");
      } catch { issues.push("proxy"); }
    }
    if (!password) issues.push("授权码");
    if (a.saveSent !== undefined && !["auto", "always", "never"].includes(string(a.saveSent))) issues.push("saveSent");
    for (const key of ["pollSeconds", "backfillDays"] as const) {
      if (a[key] !== undefined && (!Number.isFinite(a[key]) || Number(a[key]) < (key === "pollSeconds" ? 1 : 0))) issues.push(key);
    }
    const folders = object(a.folders);
    return {
      id: id || `未命名账号 ${i + 1}`, owner: a.owner === "pa" ? "pa" : "user", address, provider,
      name: string(a.name) || undefined, user: string(a.user) || address, enabled: a.enabled !== false, password, imap, smtp,
      proxy: proxy || undefined, folders: { drafts: string(folders.drafts) || undefined, sent: string(folders.sent) || undefined },
      syncSent: a.syncSent !== false, saveSent: (a.saveSent ?? (provider === "gmail" ? "never" : "auto")) as Account["saveSent"],
      pollSeconds: Number(a.pollSeconds ?? 120), backfillDays: Number(a.backfillDays ?? 30), clientId: a.clientId !== false,
      trustedAuthserv: a.trustedAuthserv === undefined && provider === "gmail" ? ["mx.google.com"] : strings(a.trustedAuthserv).map(x => x.toLowerCase()),
      issue: issues.length ? `请检查配置：${issues.join("、")}。` : undefined,
    };
  });
  const owners = new Set([...strings(config.ownerAddresses), ...accounts.filter(a => a.owner === "user" && validAddress(a.address)).map(a => a.address)].map(x => x.toLowerCase()));
  return { accounts, owners, stamp: configStamp(dir) };
}

export function configStamp(dir: string): string {
  return ["config.json", "secrets.json"].map(name => {
    const info = statSync(join(dir, name), { throwIfNoEntry: false });
    return info ? `${info.ino}/${info.mtimeMs}/${info.size}` : "";
  }).join(":");
}

export function loginHelp(provider: Provider, id: string): string {
  const step = {
    gmail: "在 Google 账号的安全设置中开启两步验证，再生成应用专用密码",
    qq: "在 QQ 邮箱网页端的「设置 → 账号」开启 IMAP/SMTP 服务并生成授权码",
    "163": "在 163 邮箱网页端的「设置 → POP3/SMTP/IMAP」开启 IMAP/SMTP 并生成客户端授权密码",
    custom: "在邮件服务商的设置里确认 IMAP/SMTP 已开启，并获取客户端密码",
  }[provider];
  return `${step}，然后运行 pa-mail login ${id}。`;
}
