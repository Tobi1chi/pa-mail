import type { ImapFlow } from "imapflow";
import type { Account } from "./config.ts";
import { subjectKey } from "./archive.ts";
import { addresses, dateIso, decodeHeader, first, messageId, parseHeaders } from "./mime.ts";
import { folders, headerSearch, rawFetch } from "./protocol.ts";
import { draftContent } from "./draft-mime.ts";
import { draftView, type DraftRow } from "./draft-store.ts";
import type { Timing } from "./types.ts";

export interface DraftContext {
  now: () => number;
  timing: Timing;
  account: (id?: string) => Account;
  imap: <T>(account: Account, fn: (client: ImapFlow) => Promise<T>) => Promise<T>;
  warn: (message: string) => void;
}

export interface RemoteDraft { raw: Buffer; uid: number; validity: string; messageId: string; revision?: number }
const uidOptions = { uid: true };

async function candidate(client: ImapFlow, uid: number, validity: string, includeDeleted = false): Promise<(RemoteDraft & { marker: string; reply?: string }) | undefined> {
  const result = await rawFetch(client, uid);
  if (!result || !result.source || (!includeDeleted && result.flags?.has("\\Deleted"))) return undefined;
  const headers = parseHeaders(result.source);
  const id = messageId(first(headers, "message-id"));
  if (!id) return undefined;
  const mark = first(headers, "x-pa-draft");
  const [marker, rev] = mark.split(/;\s*rev=/i);
  return { uid, raw: result.source, validity, messageId: id, marker, revision: rev ? Number(rev) : undefined,
    reply: messageId(first(headers, "in-reply-to")) };
}

export async function findDraft(client: ImapFlow, row: DraftRow): Promise<RemoteDraft | undefined> {
  const box = await client.mailboxOpen(row.folder!, { readOnly: true }).catch(error => {
    if ((error as { mailboxMissing?: boolean }).mailboxMissing) return undefined;
    throw error;
  });
  if (!box) return undefined;
  const validity = String(box.uidValidity);
  const rawMarker = first(parseHeaders(Buffer.from(row.raw)), "x-pa-draft").split(/;\s*rev=/i);
  const checked = new Set<number>();
  const get = (uid: number) => {
    checked.add(uid);
    return candidate(client, uid, validity).then(found => found && (
      found.marker === row.id && found.revision && rawMarker[1] && found.revision < Number(rawMarker[1]) ? undefined : found));
  };
  if (row.uid && row.validity === validity) {
    const known = await get(row.uid);
    if (known?.messageId === row.message_id) return known;
  }
  for (const [header, value] of [["X-PA-Draft", row.id], ["Message-ID", row.message_id]]) {
    const uids = (await headerSearch(client, header, value)).sort((a, b) => b - a);
    for (const uid of uids) {
      if (checked.has(uid)) continue;
      const hit = await get(uid);
      if (hit && (hit.marker === row.id || hit.messageId === row.message_id)) return hit;
    }
  }
  if (!row.in_reply_to || row.validity !== validity || !row.uid) return undefined;
  const related: RemoteDraft[] = [];
  for (const uid of await headerSearch(client, "In-Reply-To", row.in_reply_to)) {
    if (uid <= row.uid || checked.has(uid)) continue;
    const hit = await get(uid);
    if (hit?.reply === row.in_reply_to) related.push(hit);
    if (related.length > 1) return undefined;
  }
  return related[0];
}

export async function findUpload(client: ImapFlow, folder: string, messageId: string, id: string, revision: number,
  previous?: DraftRow, appended?: number): Promise<RemoteDraft | undefined> {
  const box = await client.mailboxOpen(folder, { readOnly: true });
  const validity = String(box.uidValidity);
  const searched = await headerSearch(client, "Message-ID", messageId);
  const uids = [...new Set([...(appended ? [appended] : []), ...searched.sort((a, b) => b - a)])];
  for (const uid of uids) {
    if (previous?.uid === uid && previous.validity === validity) continue;
    const hit = await candidate(client, uid, validity);
    if (!hit || hit.messageId !== messageId) continue;
    if (hit.marker === id && hit.revision === revision) return hit;
    if (uid === appended || (!hit.marker && previous?.validity === validity && previous.uid !== null && uid > previous.uid) ||
      (!hit.marker && !previous)) return hit;
  }
  return undefined;
}

export async function sentMessage(client: ImapFlow, path: string, id: string, previous?: DraftRow): Promise<boolean> {
  await client.mailboxOpen(path, { readOnly: true });
  const matches = await headerSearch(client, "Message-ID", id);
  for (const uid of matches) {
    const result = await client.fetchOne(String(uid), { headers: ["message-id"], flags: true }, uidOptions);
    if (result && result.headers) {
      if (messageId(first(parseHeaders(result.headers), "message-id")) === id) return true;
    } else {
      const existing = await client.search({ uid: String(uid) }, uidOptions);
      if (!existing || existing.includes(uid)) throw new Error("暂时无法核对已发送邮件的编号。");
    }
  }
  if (!previous) return false;
  const view = draftView(previous);
  const candidates = await client.search({ since: new Date(previous.created - 86_400_000) }, uidOptions);
  if (!candidates) throw new Error("服务器未完成已发送邮件搜索。");
  const recipients = (rows: { address: string }[]) => [...new Set(rows.map(a => a.address.toLowerCase()))].sort().join("\n");
  const target = recipients([...view.to, ...view.cc]);
  for (const uid of candidates.sort((a, b) => b - a)) {
    const result = await client.fetchOne(String(uid), { headers: ["in-reply-to", "to", "cc", "subject"], internalDate: true }, uidOptions);
    if (!result || !result.headers || Date.parse(dateIso(result.internalDate, 0)) + 999 < previous.created) continue;
    const headers = parseHeaders(result.headers);
    if (previous.in_reply_to && messageId(first(headers, "in-reply-to")) === previous.in_reply_to) return true;
    if (subjectKey(decodeHeader(first(headers, "subject"))) === subjectKey(view.subject)
      && target === recipients([...addresses(headers, "to"), ...addresses(headers, "cc")])) return true;
  }
  return false;
}

export function draftFolderAllowed(path: string, sent: string | undefined, all: Array<{ path: string; specialUse?: string }>): boolean {
  const key = path.toLowerCase();
  return key !== "inbox" && key !== sent?.toLowerCase() && !all.some(f => f.path.toLowerCase() === key && f.specialUse === "\\Sent");
}

export async function removeDraft(client: ImapFlow, row: DraftRow, account: Account): Promise<boolean> {
  if (!row.folder || !row.uid) return false;
  const { sent, all } = await folders(client, account);
  if (!draftFolderAllowed(row.folder, sent, all)) return false;
  const folder = await client.mailboxOpen(row.folder);
  if (folder.readOnly || String(folder.uidValidity) !== row.validity) return false;
  const found = await candidate(client, row.uid, String(folder.uidValidity), true);
  if (!found || found.messageId !== row.message_id || (await draftContent(found.raw)).contentHash !== draftView(row).contentHash) return false;
  if (client.capabilities.has("UIDPLUS")) {
    if (!await client.messageDelete(String(row.uid), uidOptions)) throw new Error("服务器未完成草稿清理。");
    return true;
  }
  if (!await client.messageFlagsAdd(String(row.uid), ["\\Deleted"], uidOptions)) throw new Error("服务器未标记草稿。");
  const deleted = await client.search({ deleted: true }, uidOptions);
  if (!deleted) throw new Error("服务器未确认待删除的草稿。");
  if (deleted.length !== 1 || deleted[0] !== row.uid) return false;
  const imap = client as unknown as { exec(command: string): Promise<{ next(): void }> };
  const result = await imap.exec("EXPUNGE");
  result.next();
  return true;
}
