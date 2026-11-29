import iconv from "iconv-lite";
import addressparser from "nodemailer/lib/addressparser";
import { convert } from "html-to-text";
import type { FetchMessageObject, ImapFlow, MessageStructureObject } from "imapflow";
import type { Addr, Attachment } from "./types.ts";

export const BODY_LIMIT = 1024 * 1024;
export const OWNER_SOURCE_LIMIT = 10 * BODY_LIMIT;
export const HEADER_LIMIT = 256 * 1024;

export type Headers = Map<string, string[]>;
export interface ArchivedAttachment extends Attachment { part: string; encoding?: string }
export interface ParsedMail {
  messageId?: string;
  inReplyTo?: string;
  references: string[];
  from: Addr[];
  to: Addr[];
  cc: Addr[];
  replyTo: Addr[];
  date: string;
  subject: string;
  text: string;
  html?: string;
  truncated: boolean;
  attachments: ArchivedAttachment[];
  bodySize: number;
  headers: Headers;
}

export function splitRaw(raw: Buffer): { lines: string[]; body: Buffer; newline: string } {
  const crlf = raw.indexOf("\r\n\r\n");
  const lf = raw.indexOf("\n\n");
  const windows = crlf >= 0 && (lf < 0 || crlf < lf);
  const offset = windows ? crlf : lf;
  const end = offset < 0 ? raw.length : offset;
  return {
    lines: raw.subarray(0, end).toString("latin1").split(/\r?\n(?![ \t])/),
    body: raw.subarray(offset < 0 ? end : end + (windows ? 4 : 2)),
    newline: windows ? "\r\n" : "\n",
  };
}

export function parseHeaders(raw: Buffer): Headers {
  const headers: Headers = new Map();
  for (const line of splitRaw(raw).lines) {
    const m = /^([!-9;-~]+):([\s\S]*)$/.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const value = m[2].replace(/\r?\n[ \t]+/g, " ").trim();
    const existing = headers.get(key);
    if (existing) existing.push(value);
    else headers.set(key, [value]);
  }
  return headers;
}

export function decodeText(data: Buffer, charset = "", partial = false): string {
  let encoding = charset.trim().toLowerCase().replace(/^["']|["']$/g, "");
  if (/^(?:gb[_-]?2312(?:-80)?|gbk|gb18030|cp936|x-gbk|gb_2312-80)$/.test(encoding)) encoding = "gb18030";
  if (encoding && !/^(?:utf-?8|ascii|us-ascii)$/.test(encoding) && iconv.encodingExists(encoding)) {
    const decoder = iconv.getDecoder(encoding);
    const value = decoder.write(data) + (partial ? "" : decoder.end() ?? "");
    if (!value.includes("\ufffd")) return value;
  }
  if (encoding && !iconv.encodingExists(encoding)) {
    try { return new TextDecoder(encoding, { fatal: true }).decode(data, { stream: partial }); }
    catch { /* Try default charsets below. */ }
  }
  try { return new TextDecoder("utf-8", { fatal: true }).decode(data, { stream: partial }); }
  catch {
    const decoder = iconv.getDecoder("gb18030");
    return decoder.write(data) + (partial ? "" : decoder.end() ?? "");
  }
}

function qp(data: string): Buffer {
  return Buffer.from(data.replace(/=\r?\n/g, "").replace(/=([\da-f]{2})/gi, (_, byte: string) => String.fromCharCode(parseInt(byte, 16))), "latin1");
}

export function decodeTransfer(data: Buffer, encoding?: string, partial = false): Buffer {
  switch (encoding?.toLowerCase()) {
    case "base64": {
      let value = data.toString("ascii").replace(/[^a-z0-9+/=]/gi, "");
      if (partial) value = value.slice(0, value.length - value.length % 4);
      return Buffer.from(value, "base64");
    }
    case "quoted-printable": {
      const value = data.toString("latin1");
      return qp(partial ? value.replace(/=(?:[\da-f]|\r)?$/i, "") : value);
    }
    default: return data;
  }
}

export function decodeHeader(value: string): string {
  const parts = [...value.matchAll(/=\?([^?\s]+)\?([bq])\?([^?]*)\?=/gi)];
  let result = "";
  let end = 0;
  for (let i = 0; i < parts.length; i++) {
    const current = parts[i];
    const separator = value.slice(end, current.index);
    if (i === 0 || separator.trim()) result += decodeText(Buffer.from(separator, "latin1"));
    const bytes = (part: RegExpMatchArray) => part[2].toLowerCase() === "b"
      ? Buffer.from(part[3], "base64") : qp(part[3].replace(/_/g, " "));
    const chunks = [bytes(current)];
    end = current.index! + current[0].length;
    while (i + 1 < parts.length) {
      const next = parts[i + 1];
      if (next[1].toLowerCase() !== current[1].toLowerCase() || value.slice(end, next.index).trim()) break;
      chunks.push(bytes(next));
      end = next.index! + next[0].length;
      i++;
    }
    result += decodeText(Buffer.concat(chunks), current[1]);
  }
  return result + decodeText(Buffer.from(value.slice(end), "latin1"));
}

export const first = (headers: Headers, key: string): string => headers.get(key)?.[0] ?? "";
export function addresses(headers: Headers, key: string): Addr[] {
  return (headers.get(key) ?? []).flatMap(value => addressparser(value, { flatten: true }))
    .map(({ name, address }) => ({ address: decodeHeader(address), ...(name ? { name: decodeHeader(name) } : {}) }));
}

export function messageIds(value: string): string[] {
  return [...value.matchAll(/<([^<>\s]+)>/g)].map(match => `<${match[1]}>`);
}

export function messageId(value: string): string | undefined {
  return messageIds(value)[0] ?? (/^[^\s<>]+@[^\s<>]+$/.test(value) ? `<${value}>` : undefined);
}

export function dateIso(value: string | Date | undefined, fallback: number): string {
  const ms = value instanceof Date ? +value : Date.parse(value ?? "");
  return new Date(Number.isFinite(ms) ? ms : fallback).toISOString();
}

const hidden = [
  "script", "style", "head", "template", "[hidden]", '[aria-hidden="true"]',
  '[style*="display:none"]', '[style*="visibility:hidden"]', '[style*="mso-hide:all"]',
];
const quotes = ["blockquote", ".gmail_quote", ".yahoo_quoted", ".protonmail_quote", "#divRplyFwdMsg", "#appendonsend", ".moz-cite-prefix", ".mail-editor-reference", ".foxmail_quote", "#replySplit"];
const tagStyle = (html: string) => html.replace(/(<[^>]*?\bstyle\s*=\s*)(["'])([^]*?)\2/gi,
  (_, start: string, quote: string, style: string) => start + quote + style.toLowerCase().replace(/\s+/g, "") + quote);

export function htmlText(html: string, owner = false): string {
  return convert(tagStyle(html), {
    wordwrap: false,
    selectors: [
      { selector: "a", options: { ignoreHref: true } },
      { selector: "img", format: "skip" },
      ...[...hidden, ...(owner ? quotes : [])].map(selector => ({ selector, format: "skip" })),
    ],
  });
}

export function ownerHtmlPrefix(html: string): { text: string; quoted: boolean } {
  const marker = /<blockquote\b|<[^>]*\b(?:class|id)\s*=\s*(?:["'][^"']*)?\b(?:gmail_quote|yahoo_quoted|protonmail_quote|divRplyFwdMsg|appendonsend|moz-cite-prefix|mail-editor-reference|foxmail_quote|replySplit)\b/i.exec(html);
  return { text: htmlText(marker ? html.slice(0, marker.index) : html, true), quoted: !!marker };
}

function mimeParts(node: MessageStructureObject): { plain: MessageStructureObject[]; html: MessageStructureObject[]; attachments: ArchivedAttachment[] } {
  const plain: MessageStructureObject[] = [];
  const html: MessageStructureObject[] = [];
  const attachments: ArchivedAttachment[] = [];
  function walk(part: MessageStructureObject): void {
    const name = part.dispositionParameters?.filename ?? part.parameters?.name;
    if (part.disposition === "attachment" || name || part.type === "message/rfc822") {
      attachments.push({ index: attachments.length, name: name || `附件 ${attachments.length + 1}`, mime: part.type,
        size: part.size ?? 0, part: part.part || "1", encoding: part.encoding });
    } else if (part.childNodes?.length) part.childNodes.forEach(walk);
    else if (part.type === "text/plain") plain.push(part);
    else if (part.type === "text/html") html.push(part);
    else if (part.part && !part.type.startsWith("multipart/")) {
      attachments.push({ index: attachments.length, name: `附件 ${attachments.length + 1}`, mime: part.type,
        size: part.size ?? 0, part: part.part, encoding: part.encoding });
    }
  }
  walk(node);
  return { plain, html, attachments };
}

export async function fetchPart(client: ImapFlow, uid: number, key: string, maxLength: number): Promise<Buffer | undefined> {
  const result = await client.fetchOne(String(uid), { bodyParts: [{ key, start: 0, maxLength }] }, { uid: true, binary: false });
  return result ? key === "HEADER" ? result.headers : result.bodyParts?.get(key.toLowerCase()) : undefined;
}

export class FetchUnavailable extends Error {}

export function mailHeader(raw: Buffer | undefined, date: string) {
  const headers = raw ? parseHeaders(raw) : new Map<string, string[]>();
  return {
    headers,
    messageId: messageId(first(headers, "message-id")),
    references: messageIds(first(headers, "references")),
    inReplyTo: messageId(first(headers, "in-reply-to")),
    from: addresses(headers, "from"), to: addresses(headers, "to"), cc: addresses(headers, "cc"), replyTo: addresses(headers, "reply-to"),
    date: dateIso(first(headers, "date"), Date.parse(date)),
    subject: decodeHeader(first(headers, "subject")),
  };
}

export async function requiredPart(client: ImapFlow, uid: number, key: string, maxLength: number): Promise<Buffer> {
  const data = await fetchPart(client, uid, key, maxLength).catch(() => undefined);
  if (!data) throw new FetchUnavailable();
  return data;
}

export async function parseMail(client: ImapFlow, meta: FetchMessageObject, base: ReturnType<typeof mailHeader>,
  ownerHtml?: (from: Addr[], recipients: Addr[]) => boolean): Promise<ParsedMail> {
  if (!meta.bodyStructure) throw new Error("邮件缺少 MIME 结构。");
  const { plain, html, attachments } = mimeParts(meta.bodyStructure);
  const read = async (parts: MessageStructureObject[]) => {
    let text = "";
    let remaining = BODY_LIMIT;
    let truncated = false;
    for (const part of parts) {
      if (!remaining) { truncated = true; break; }
      const data = await requiredPart(client, meta.uid, part.part || "1", remaining);
      const partial = data.length > remaining || (part.size ?? 0) > data.length;
      if (text) text += "\n";
      text += decodeText(decodeTransfer(data.subarray(0, remaining), part.encoding, partial), part.parameters?.charset, partial);
      truncated ||= partial;
      remaining -= Math.min(remaining, data.length);
    }
    return { text, truncated };
  };
  const plainText = await read(plain);
  const useHtml = !plainText.text.trim();
  const htmlBody = html.length && (useHtml || ownerHtml?.(base.from, [...base.to, ...base.cc])) ? await read(html) : undefined;
  return { ...base, text: useHtml && htmlBody ? htmlText(htmlBody.text) : plainText.text, html: htmlBody?.text,
    truncated: plainText.truncated || (useHtml && !!htmlBody?.truncated), attachments,
    bodySize: [...plain, ...html].reduce((total, p) => total + (p.size ?? 0), 0) || meta.size || 0 };
}
