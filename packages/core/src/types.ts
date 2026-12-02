export interface Timing {
  reconnectMinMs: number;
  reconnectMaxMs: number;
  authConfirmMs: number;
  authRetryMs: number;
  pollMs: number;
  connectTimeoutMs: number;
  socketTimeoutMs: number;
  smtpTimeoutMs: number;
  outboxRetryMs: number;
  sentCheckMs: number[];
  unknownCheckMs: number[];
  configPollMs: number;
}

export interface ServiceOptions {
  dataDir: string;
  timing?: Partial<Timing>;
  logger?: { info(m: string): void; warn(m: string): void; error(m: string): void };
  now?: () => number;
  dnsResolver?: (name: string, rr: string) => Promise<unknown>;
  mode?: "daemon" | "client";
}

export interface CheckPart { ok: boolean; detail: string }
export interface AccountStatus {
  id: string;
  owner: "user" | "pa";
  address: string;
  provider: string;
  state: "connected" | "connecting" | "reconnecting" | "needs-login" | "needs-config" | "disabled" | "stopped" | "standby";
  mode?: "idle" | "poll";
  backfilling?: boolean;
  detail?: string;
  lastSyncAt?: string;
  lastMailAt?: string;
  mailCount: number;
  pendingEvents: number;
}

export interface ExternalEvent {
  id: string;
  source: string;
  kind: string;
  occurredAt: string;
  asked: boolean;
  summary: string;
  refs: string[];
  trust: "system" | "external";
  topic?: string;
  data?: Record<string, unknown>;
}

export interface Publisher {
  publish(e: ExternalEvent): Promise<{ accepted: boolean; duplicate: boolean }>;
}

export interface Addr { name?: string; address: string }
export interface SearchQuery {
  text?: string;
  account?: string;
  from?: string;
  to?: string;
  person?: string;
  since?: string;
  until?: string;
  folder?: "inbox" | "sent";
  unrepliedOnly?: boolean;
  limit?: number;
  offset?: number;
}
export interface SearchResult {
  id: string;
  account: string;
  folder: "inbox" | "sent";
  from: Addr;
  to: Addr[];
  subject: string;
  date: string;
  threadId: string;
  excerpt: string;
  hasAttachments: boolean;
  replied: boolean;
}
export interface ReadQuery { id: string; offset?: number; maxChars?: number }
export interface ReadResult { threadId: string; account: string; messages: MailView[] }
export interface Attachment { index: number; name: string; mime: string; size: number }
export interface OwnerNote { verified: boolean; how: string; text: string }
export interface MailView {
  id: string;
  messageId?: string;
  webUrl?: string;
  account: string;
  folder: "inbox" | "sent";
  from: Addr;
  to: Addr[];
  cc: Addr[];
  replyTo: Addr[];
  date: string;
  subject: string;
  text: string;
  truncated: boolean;
  nextOffset?: number;
  attachments: Attachment[];
  owner?: OwnerNote;
  parseError?: string;
}
export interface DraftInput {
  draftId?: string;
  account?: string;
  replyTo?: string;
  replyAll?: boolean;
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  body: string;
  quote?: boolean;
}
export type DraftState = "draft" | "sending" | "sent" | "unknown" | "failed" | "gone" | "sent-elsewhere";
export interface DraftView {
  draftId: string;
  account: string;
  revision: number;
  state: DraftState;
  from: Addr;
  to: Addr[];
  cc: Addr[];
  bcc: Addr[];
  subject: string;
  text: string;
  attachments: Array<{ name: string; size: number }>;
  replyToMailId?: string;
  folder?: string;
  contentHash: string;
  note?: string;
}

export class MailError extends Error {
  readonly containsExternal: boolean;

  constructor(message: string, containsExternal = false) {
    super(message);
    this.name = "MailError";
    this.containsExternal = containsExternal;
  }
}

export class DraftChangedError extends MailError {
  readonly draft: DraftView;
  constructor(draft: DraftView, message = "邮件 App 里的草稿已修改，请先确认新版。") {
    super(message);
    this.name = "DraftChangedError";
    this.draft = draft;
  }
}

export type SendPreview =
  | { ok: true; draft: DraftView; warning?: string }
  | { ok: false; reason: "changed" | "sent-elsewhere" | "gone" | "already-sent" | "sending" | "unknown" | "stale-revision" | "account"; message: string; draft?: DraftView };
export type SendOutcome =
  | { status: "sent"; messageId: string; rejected: string[]; savedToSent: "server" | "pa" | "no" | "pending"; draftRemoved: boolean; message: string }
  | { status: "not-sent"; reason: string; message: string; containsExternal?: true }
  | { status: "unknown"; message: string };
export interface SendOptions { revision?: number; resendUnknown?: boolean }
export interface SendInput extends SendOptions { draftId: string; revision: number; contentHash: string }
export interface MailService {
  start(): Promise<void>;
  stop(): Promise<void>;
  status(): AccountStatus[];
  syncNow(accountId?: string): Promise<void>;
  search(q: SearchQuery): SearchResult[];
  read(q: ReadQuery): ReadResult;
  fetchAttachment(mailId: string, index: number): Promise<{ path: string; name: string; mime: string; size: number }>;
  draft(d: DraftInput): Promise<DraftView>;
  getDraft(draftId: string): DraftView;
  listDrafts(): DraftView[];
  prepareSend(draftId: string, o?: SendOptions): Promise<SendPreview>;
  send(p: SendInput): Promise<SendOutcome>;
  listFolders(accountId: string): Promise<Array<{ path: string; specialUse?: string }>>;
  checkAccount(accountId: string): Promise<{ imap: CheckPart; smtp: CheckPart; idle: boolean; drafts?: string; sent?: string }>;
  setPublisher(p: Publisher | undefined): () => void;
}
