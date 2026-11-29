import { createHash } from "node:crypto";
import MailComposer from "nodemailer/lib/mail-composer";
import { simpleParser } from "mailparser";
import addressparser from "nodemailer/lib/addressparser";
import type { Account } from "./config.ts";
import { validAddress } from "./config.ts";
import { addresses, decodeHeader, first, htmlText, messageId, parseHeaders, splitRaw } from "./mime.ts";
import { MailError, type Addr, type DraftView } from "./types.ts";

export interface DraftContent {
  from: Addr;
  to: Addr[];
  cc: Addr[];
  bcc: Addr[];
  subject: string;
  text: string;
  attachments: DraftView["attachments"];
  contentHash: string;
}
const normalize = (s: string) => s.replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").replace(/\n+$/, "");
const hash = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const readMime = (raw: Buffer) => simpleParser(raw, { skipHtmlToText: true, skipTextToHtml: true, skipImageLinks: true });

export function parseRecipient(value: string): Addr {
  const text = value.trim();
  const invalid = () => new MailError("有收件人地址格式不正确，请填写单个邮箱地址，可带显示名。");
  if (/[\p{Cc}]/u.test(value)) throw invalid();
  if (validAddress(text)) return { address: text };
  const match = /^.*<\s*([^<>]+)\s*>$/u.exec(text);
  if (!match || !validAddress(match[1].trim())) throw invalid();
  const parsed = addressparser(text);
  if (parsed.length !== 1 || parsed[0].address !== match[1].trim()) throw invalid();
  const { name, address } = parsed[0];
  return name ? { name, address } : { address };
}

export async function draftHasRichContent(raw: Buffer): Promise<boolean> {
  const mime = await readMime(raw);
  return mime.html !== false || mime.attachments.length > 0;
}

export async function draftContent(raw: Buffer): Promise<DraftContent> {
  const parsed = await readMime(raw);
  const headers = parseHeaders(raw);
  const from = addresses(headers, "from")[0] ?? { address: "" };
  const to = addresses(headers, "to"), cc = addresses(headers, "cc"), bcc = addresses(headers, "bcc");
  const subject = decodeHeader(first(headers, "subject"));
  const text = normalize(parsed.text ?? "");
  const attachments = parsed.attachments.map(a => ({ name: a.filename ?? "附件", size: a.size }));
  const inReplyTo = messageId(first(headers, "in-reply-to"));
  const html = parsed.html ? normalize(parsed.html) : "";
  const contentHash = hash(JSON.stringify([addresses(headers, "from"), to, cc, bcc, subject, inReplyTo, text,
    parsed.attachments.map((a, i) => [attachments[i].name, hash(a.content)]), html]));
  return { from, to, cc, bcc, subject, text: text || (html ? htmlText(html) : ""), attachments, contentHash };
}

export function compose(account: Account, input: {
  id: string; revision: number; messageId: string; now: number; subject: string; text: string;
  to: Addr[]; cc: Addr[]; bcc: Addr[]; inReplyTo?: string; references?: string[];
}): Promise<Buffer> {
  const composer = new MailComposer({
    from: { name: account.name ?? "", address: account.address },
    to: input.to.map(a => ({ name: a.name ?? "", address: a.address })),
    cc: input.cc.map(a => ({ name: a.name ?? "", address: a.address })),
    bcc: input.bcc.map(a => ({ name: a.name ?? "", address: a.address })),
    subject: input.subject, text: input.text, date: new Date(input.now), messageId: input.messageId,
    inReplyTo: input.inReplyTo, references: input.references,
    headers: { "X-PA-Draft": `${input.id}; rev=${input.revision}` },
    disableFileAccess: true, disableUrlAccess: true,
  });
  const node = composer.compile();
  node.keepBcc = true;
  return node.build();
}

export function forDelivery(raw: Buffer, now: number): Buffer {
  const { lines, body, newline } = splitRaw(raw);
  const result: string[] = [];
  let dated = false;
  for (const line of lines) {
    if (/^(?:bcc|x-pa-draft):/i.test(line)) continue;
    if (/^date:/i.test(line)) {
      if (!dated) result.push(`Date: ${new Date(now).toUTCString().replace("GMT", "+0000")}`);
      dated = true;
    } else result.push(line);
  }
  if (!dated) result.push(`Date: ${new Date(now).toUTCString().replace("GMT", "+0000")}`);
  return Buffer.concat([Buffer.from(result.join(newline) + newline + newline, "latin1"), body]);
}
