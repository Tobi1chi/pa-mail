import { closeSync, openSync, chmodSync, existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { privateDirectory } from "./config.ts";

export function openPrivateDb(path: string, timeout = 5000): DatabaseSync {
  closeSync(openSync(path, "a", 0o600));
  chmodSync(path, 0o600);
  return new DatabaseSync(path, { timeout });
}

export class Store {
  readonly db: DatabaseSync;
  readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
    privateDirectory(dir);
    privateDirectory(join(dir, "attachments"));
    const path = join(dir, "mail.sqlite");
    this.db = openPrivateDb(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS cursors (
        account TEXT NOT NULL, path TEXT NOT NULL, validity TEXT NOT NULL, last_uid INTEGER NOT NULL,
        baseline INTEGER NOT NULL, since INTEGER NOT NULL, reset_cutoff INTEGER, completed_at INTEGER,
        PRIMARY KEY(account, path)
      );
      CREATE TABLE IF NOT EXISTS fetch_retries (
        account TEXT NOT NULL, path TEXT NOT NULL, validity TEXT NOT NULL, uid INTEGER NOT NULL,
        attempts INTEGER NOT NULL, header BLOB, internal_date TEXT, size INTEGER,
        PRIMARY KEY(account, path, validity, uid)
      );
      CREATE TABLE IF NOT EXISTS mail (
        id INTEGER PRIMARY KEY, account TEXT NOT NULL, folder TEXT NOT NULL, message_id TEXT,
        signature TEXT NOT NULL, fingerprint TEXT NOT NULL, thread INTEGER NOT NULL, date TEXT NOT NULL,
        sender TEXT NOT NULL, recipient TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL, view TEXT NOT NULL,
        in_reply_to TEXT, refs TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS mail_identity ON mail(account, message_id, signature);
      CREATE INDEX IF NOT EXISTS mail_fingerprint ON mail(account, fingerprint) WHERE message_id IS NULL;
      CREATE INDEX IF NOT EXISTS mail_thread ON mail(account, thread, date, id);
      CREATE INDEX IF NOT EXISTS mail_recent ON mail(date DESC, id DESC);
      CREATE VIRTUAL TABLE IF NOT EXISTS mail_fts USING fts5(subject, sender, recipient, body, tokenize='trigram');
      CREATE TABLE IF NOT EXISTS locations (
        account TEXT NOT NULL, path TEXT NOT NULL, validity TEXT NOT NULL, uid INTEGER NOT NULL,
        mail_id INTEGER NOT NULL REFERENCES mail(id), folder TEXT NOT NULL,
        PRIMARY KEY(account, path, validity, uid)
      );
      CREATE INDEX IF NOT EXISTS locations_mail ON locations(mail_id);
      CREATE TABLE IF NOT EXISTS inbox_seen (mail_id INTEGER PRIMARY KEY REFERENCES mail(id));
      CREATE TABLE IF NOT EXISTS thread_keys (
        account TEXT NOT NULL, key TEXT NOT NULL, thread INTEGER NOT NULL, PRIMARY KEY(account, key)
      );
      CREATE INDEX IF NOT EXISTS thread_keys_thread ON thread_keys(account, thread);
      CREATE TABLE IF NOT EXISTS threads (id INTEGER PRIMARY KEY, account TEXT NOT NULL, merged_into INTEGER);
      CREATE TABLE IF NOT EXISTS outbox (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, account TEXT NOT NULL, created INTEGER NOT NULL, event TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS account_live (id TEXT PRIMARY KEY, status TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS auth (
        account TEXT PRIMARY KEY, episode INTEGER NOT NULL, active INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS drafts (
        id TEXT PRIMARY KEY, account TEXT NOT NULL, revision INTEGER NOT NULL, state TEXT NOT NULL, view TEXT NOT NULL,
        raw BLOB NOT NULL, message_id TEXT NOT NULL, in_reply_to TEXT, folder TEXT, uid INTEGER, validity TEXT,
        created INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS draft_uploads (
        id TEXT PRIMARY KEY, account TEXT NOT NULL, folder TEXT NOT NULL, raw BLOB NOT NULL,
        base_revision INTEGER, created INTEGER NOT NULL, view TEXT NOT NULL, message_id TEXT NOT NULL,
        in_reply_to TEXT, attempted INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS draft_numbers (id INTEGER PRIMARY KEY AUTOINCREMENT);
      CREATE TABLE IF NOT EXISTS deliveries (
        draft TEXT PRIMARY KEY REFERENCES drafts(id), kind TEXT NOT NULL, started INTEGER NOT NULL, step INTEGER NOT NULL,
        next_at INTEGER, raw BLOB, message_id TEXT NOT NULL, rejected TEXT NOT NULL DEFAULT '[]',
        save_state TEXT NOT NULL DEFAULT 'pending', removed INTEGER NOT NULL DEFAULT 0, cleanup_done INTEGER NOT NULL DEFAULT 0,
        append_attempted INTEGER NOT NULL DEFAULT 0
      );
    `);
    for (const suffix of ["-wal", "-shm"]) if (existsSync(path + suffix)) chmodSync(path + suffix, 0o600);
  }

  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}

export function tryLease(dir: string, filename = "sync.lock.sqlite"): DatabaseSync | undefined {
  const db = openPrivateDb(join(dir, filename), 0);
  try {
    db.exec("BEGIN EXCLUSIVE");
    return db;
  } catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode === 5) return undefined;
    throw error;
  }
}
