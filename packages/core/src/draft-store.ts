import type { Store } from "./store.ts";
import { MailError, type DraftState, type DraftView, type SendOutcome } from "./types.ts";

export interface DraftRow {
  id: string;
  account: string;
  revision: number;
  state: DraftState;
  view: string;
  raw: Uint8Array;
  message_id: string;
  in_reply_to: string | null;
  folder: string | null;
  uid: number | null;
  validity: string | null;
  created: number;
}
export interface UploadRow {
  id: string;
  account: string;
  folder: string;
  raw: Uint8Array;
  base_revision: number | null;
  created: number;
  view: string;
  message_id: string;
  in_reply_to: string | null;
  attempted: number;
}
export interface Delivery {
  draft: string;
  kind: "sending" | "sent" | "unknown";
  started: number;
  step: number;
  next_at: number | null;
  raw: Uint8Array;
  message_id: string;
  rejected: string;
  save_state: "server" | "pa" | "no" | "pending";
  removed: number;
  cleanup_done: number;
  append_attempted: number;
}

export function draftView(row: Pick<DraftRow, "view" | "revision" | "state">): DraftView {
  const { quote: _quote, ...view } = JSON.parse(row.view) as StoredDraftView;
  return { ...view, revision: row.revision, state: row.state };
}

export type StoredDraftView = DraftView & { quote?: boolean };
export const draftQuote = (row: DraftRow): boolean | undefined => (JSON.parse(row.view) as StoredDraftView).quote;

export class DraftStore {
  readonly store: Store;
  constructor(store: Store) { this.store = store; }
  get db() { return this.store.db; }

  get(id: string): DraftRow {
    const row = this.db.prepare("SELECT * FROM drafts WHERE id=?").get(id) as unknown as DraftRow | undefined;
    if (!row) throw new MailError(`找不到草稿 ${id}。`);
    return row;
  }
  list(): DraftView[] {
    return (this.db.prepare("SELECT * FROM drafts ORDER BY created DESC,id DESC").all() as unknown as DraftRow[]).map(draftView);
  }
  reserve(): string {
    return `draft:${this.db.prepare("INSERT INTO draft_numbers DEFAULT VALUES").run().lastInsertRowid}`;
  }
  persist(view: StoredDraftView, raw: Buffer, messageId: string, reply: string | null, created: number, uid?: number, validity?: string): void {
    this.db.prepare(`INSERT INTO drafts(id,account,revision,state,view,raw,message_id,in_reply_to,folder,uid,validity,created)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,state=excluded.state,
      view=excluded.view,raw=excluded.raw,message_id=excluded.message_id,in_reply_to=excluded.in_reply_to,folder=excluded.folder,
      uid=excluded.uid,validity=excluded.validity`)
      .run(view.draftId, view.account, view.revision, view.state, JSON.stringify(view), raw, messageId, reply,
        view.folder ?? null, uid ?? null, validity ?? null, created);
  }
  state(id: string, state: DraftState): void {
    this.db.prepare("UPDATE drafts SET state=? WHERE id=?").run(state, id);
  }
  position(id: string, uid: number, validity: string): void {
    this.db.prepare("UPDATE drafts SET uid=?,validity=? WHERE id=?").run(uid, validity, id);
  }
  stage(view: StoredDraftView, raw: Buffer, id: string, reply: string | null, now: number, previous?: DraftRow): void {
    this.db.prepare(`INSERT INTO draft_uploads(id,account,folder,raw,base_revision,created,view,message_id,in_reply_to)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(view.draftId, view.account, view.folder!, raw, previous?.revision ?? null, now, JSON.stringify(view), id, reply);
  }
  upload(id: string): UploadRow | undefined {
    return this.db.prepare("SELECT * FROM draft_uploads WHERE id=?").get(id) as unknown as UploadRow | undefined;
  }
  finishUpload(upload: UploadRow, view: StoredDraftView, raw: Buffer, uid: number, validity: string): void {
    this.store.transaction(() => {
      this.persist(view, raw, upload.message_id, upload.in_reply_to, upload.created, uid, validity);
      this.db.prepare("DELETE FROM draft_uploads WHERE id=?").run(upload.id);
    });
  }
  beginSend(row: DraftRow, raw: Buffer, now: number): boolean {
    return this.store.transaction(() => {
      const changed = this.db.prepare("UPDATE drafts SET state='sending' WHERE id=? AND revision=? AND state=?").run(row.id, row.revision, row.state).changes;
      if (!changed) return false;
      this.db.prepare(`INSERT OR REPLACE INTO deliveries(draft,kind,started,step,next_at,raw,message_id) VALUES (?,'sending',?,0,?,?,?)`)
        .run(row.id, now, now, raw, row.message_id);
      return true;
    });
  }
  finishSend(id: string, result: { status: "sent"; rejected: string[] } | { status: "failed" | "unknown" }, now: number): void {
    this.store.transaction(() => {
      this.state(id, result.status);
      if (result.status === "failed") this.db.prepare("DELETE FROM deliveries WHERE draft=?").run(id);
      else this.db.prepare("UPDATE deliveries SET kind=?,rejected=?,started=?,next_at=? WHERE draft=?")
        .run(result.status, JSON.stringify(result.status === "sent" ? result.rejected : []), now, now, id);
    });
  }
  delivery(id: string): Delivery | undefined {
    return this.db.prepare("SELECT * FROM deliveries WHERE draft=?").get(id) as unknown as Delivery | undefined;
  }
  outcome(id: string): SendOutcome {
    const d = this.delivery(id)!;
    return { status: "sent", messageId: d.message_id, rejected: JSON.parse(d.rejected), savedToSent: d.save_state,
      draftRemoved: !!d.removed, message: "邮件已发送。" };
  }
}
