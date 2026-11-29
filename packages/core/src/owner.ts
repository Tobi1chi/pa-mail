import { Resolver } from "node:dns/promises";
import type { ImapFlow } from "imapflow";
import { dkimVerify } from "mailauth/lib/dkim/verify.js";
import type { Account } from "./config.ts";
import { first, OWNER_SOURCE_LIMIT, ownerHtmlPrefix, type ParsedMail } from "./mime.ts";
import type { OwnerNote, ServiceOptions } from "./types.ts";

const domainOf = (address: string) => address.slice(address.lastIndexOf("@") + 1).toLowerCase();
const quoteStart = /^(?:\s*[-–—]{3,}\s*(?:Forwarded message|Original Message|原始邮件|转发的原文|回复的原邮件)|\s*(?:发件人|From)\s*[:：]\s*\S|\s*On .+ wrote\s*[:：]|\s*在\s*.+写道\s*[:：])/i;
const forwarded = /^\s*(?:fwd?|转发)\s*[:：]/i;

export function ownerWritten(mail: Pick<ParsedMail, "text" | "html" | "subject">): { text: string; clear: boolean } {
  const html = mail.html === undefined ? undefined : ownerHtmlPrefix(mail.html);
  const marker = (line: string) => quoteStart.test(line) || /^\s*>/.test(line);
  const quoteIndex = (lines: string[]) => lines.findIndex((line, index) => {
    if (marker(line)) return true;
    if (!/^\s*(?:On\b|在\s*)/i.test(line)) return false;
    const continuation = lines.slice(index + 1, index + 3);
    return continuation.some((next, offset) => next.trim() && (offset === 0 || continuation[0].trim())
      && quoteStart.test([line, ...continuation.slice(0, offset + 1)].map(part => part.trim()).join(" ")));
  });
  const plain = mail.text.split(/\r?\n/);
  const plainQuote = quoteIndex(plain);
  const lines = html?.quoted || (html && plainQuote < 0) ? html.text.split(/\r?\n/) : plain;
  const split = lines === plain ? plainQuote : quoteIndex(lines);
  const clear = !!html?.quoted || split >= 0;
  if (forwarded.test(mail.subject) && !clear) return { text: "", clear: false };
  const prefix = lines.slice(0, split < 0 ? lines.length : split);
  const signature = prefix.findIndex(line => /^-- $/.test(line) || line === "--");
  return { text: prefix.slice(0, signature < 0 ? prefix.length : signature).filter(line => !/^\s*>/.test(line)).join("\n").trim(), clear: true };
}

function stripComments(value: string): string {
  let depth = 0;
  let quoted = false;
  let escaped = false;
  let output = "";
  for (const c of value) {
    if (!escaped && c === '"' && !depth) quoted = !quoted;
    if (!escaped && !quoted && c === "(") { depth++; continue; }
    if (!escaped && !quoted && c === ")" && depth) { depth--; continue; }
    if (!depth) output += c;
    escaped = !escaped && c === "\\";
  }
  return output;
}

function trustedDmarc(header: string, trusted: string[], fromDomain: string): boolean {
  const [authserv, ...methods] = stripComments(header).match(/(?:[^;"\\]|\\.|"(?:[^"\\]|\\.)*")+/g) ?? [];
  const name = authserv?.trim().match(/^"?([\w.-]+)"?(?:\s+\d+)?$/)?.[1].toLowerCase();
  if (!name || !trusted.includes(name)) return false;
  return methods.some(method => {
    if (!/^\s*dmarc\s*=\s*pass(?=\s|$)/i.test(method)) return false;
    const properties = [...method.matchAll(/(?:^|\s)([\w.-]+)\s*=\s*("(?:[^"\\]|\\.)*"|[^\s"]+)/g)];
    const domains = properties.filter(property => property[1].toLowerCase() === "header.from");
    return domains.length === 1 && domains[0][2].replace(/^"|"$/g, "").toLowerCase() === fromDomain;
  });
}

async function checkDkim(source: Buffer, lookup: ServiceOptions["dnsResolver"], signal?: AbortSignal) {
  const resolver = lookup ? undefined : new Resolver({ timeout: 1500, tries: 1 });
  const deadline = AbortSignal.timeout(5000);
  const stop = signal ? AbortSignal.any([deadline, signal]) : deadline;
  const aborted = () => resolver?.cancel();
  stop.addEventListener("abort", aborted, { once: true });
  try {
    const lookupTxt = async (name: string, rr: string) => {
      stop.throwIfAborted();
      return (lookup ? await lookup(name, rr) : await resolver!.resolveTxt(name)) as string[][] | string[];
    };
    const timedOut = new Promise<never>((_, reject) => {
      if (stop.aborted) reject(stop.reason);
      else stop.addEventListener("abort", () => reject(stop.reason), { once: true });
    });
    return await Promise.race([dkimVerify(source, { strict: true, resolver: lookupTxt }), timedOut]);
  } finally {
    stop.removeEventListener("abort", aborted);
  }
}

export async function verifyOwner(client: ImapFlow, account: Account, owners: Set<string>, mail: ParsedMail,
  uid: number, size: number | undefined, resolver?: ServiceOptions["dnsResolver"], signal?: AbortSignal): Promise<OwnerNote | undefined> {
  if (account.owner !== "pa" || !mail.from.some(from => owners.has(from.address.toLowerCase()))) return undefined;
  const fail = (how: string): OwnerNote => ({ verified: false, how, text: "" });
  if (mail.from.length !== 1 || mail.headers.get("from")?.length !== 1) return fail("邮件没有唯一的发件人。");
  if (![...mail.to, ...mail.cc].some(a => a.address.toLowerCase() === account.address.toLowerCase())) return fail("收件人和抄送中没有这个 PA 邮箱。");
  const fromDomain = domainOf(mail.from[0].address);
  let how = "";
  if (trustedDmarc(first(mail.headers, "authentication-results"), account.trustedAuthserv, fromDomain)) how = "可信邮件服务器的 DMARC 验证通过";
  else {
    if (!first(mail.headers, "dkim-signature")) return fail("可信 DMARC 未通过，邮件也没有 DKIM 签名。");
    if (size !== undefined && size > OWNER_SOURCE_LIMIT) return fail("邮件原文超过 10 MiB，未进行 DKIM 验证。");
    const result = await client.fetchOne(String(uid), { source: { start: 0, maxLength: OWNER_SOURCE_LIMIT + 1 } }, { uid: true, binary: false });
    const source = result ? result.source : undefined;
    if (!source || source.length > OWNER_SOURCE_LIMIT || (size !== undefined && source.length < size)) return fail("原文不完整或超过 10 MiB，未进行 DKIM 验证。");
    const required = ["from", "to", ...(mail.headers.has("cc") ? ["cc"] : []), "subject"];
    try {
      const checked = await checkDkim(source, resolver, signal);
      const valid = checked.results.some(signature => {
        if (signature.status.result !== "pass" || !signature.status.aligned || signature.canonBodyLengthLimited) return false;
        const keys = signature.signingHeaders?.keys.toLowerCase().split(/\s*:\s*/) ?? [];
        return required.every(header => keys.filter(key => key === header).length >= Math.max(1, mail.headers.get(header)?.length ?? 0));
      });
      if (valid) how = "本地 DKIM 验证通过，签名域与发件域对齐";
    } catch {
      return fail("DKIM 验证未完成。");
    }
    if (!how) return fail("没有通过验证且覆盖关键头部和完整正文的对齐 DKIM 签名。");
  }
  const { text, clear } = ownerWritten(mail);
  return { verified: true, how: clear ? how : `${how}，无法分清主人写的部分和转发原文`, text };
}
