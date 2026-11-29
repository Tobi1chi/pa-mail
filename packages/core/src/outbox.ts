import { DAY } from "./archive.ts";
import type { Store } from "./store.ts";
import type { ExternalEvent, Publisher } from "./types.ts";

export class Outbox {
  private publisher?: Publisher;
  private generation = 0;
  private running = false;
  private queued = false;
  private closed = false;
  private readonly store: Store;
  private readonly now: () => number;
  private readonly warn: () => void;
  private readonly realtime: () => boolean;
  private readonly interval: number;
  private readonly stopSignal = new AbortController();
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(store: Store, now: () => number, interval: number, realtime: () => boolean, warn: () => void) {
    this.store = store;
    this.now = now;
    this.warn = warn;
    this.realtime = realtime;
    this.interval = interval;
    this.timer = setInterval(() => this.kick(), interval);
    this.timer.unref();
  }

  set(publisher?: Publisher): () => void {
    this.publisher = publisher;
    const generation = ++this.generation;
    this.kick();
    return () => {
      if (this.generation === generation) this.set();
    };
  }

  kick(): void {
    if (this.closed || (!this.realtime() && !this.publisher)) return;
    if (this.running) { this.queued = true; return; }
    this.running = true;
    void this.flush().catch(() => this.warn()).finally(() => {
      this.running = false;
      if (this.queued) { this.queued = false; this.kick(); }
    });
  }

  private async flush(): Promise<void> {
    const db = this.store.db;
    const now = this.now();
    const realtime = this.realtime();
    db.prepare("DELETE FROM outbox WHERE created<?").run(now - 14 * DAY);
    const publisher = this.publisher, generation = this.generation;
    if (!publisher) return;
    const before = realtime ? Number.MAX_SAFE_INTEGER : now - 2 * this.interval;
    const max = Number(db.prepare("SELECT coalesce(max(seq),0) AS n FROM outbox").get()!.n);
    const batch = db.prepare("SELECT seq,id,event FROM outbox WHERE seq>? AND seq<=? AND created<? ORDER BY seq LIMIT 100");
    let seq = 0;
    while (!this.closed && this.generation === generation && seq < max) {
      const rows = batch.all(seq, max, before);
      if (!rows.length) break;
      for (const row of rows) {
        if (this.closed || this.generation !== generation) return;
        seq = Number(row.seq);
        try {
          const result = await this.publish(publisher, JSON.parse(String(row.event)) as ExternalEvent);
          if (this.closed) return;
          if (result.accepted || result.duplicate) db.prepare("DELETE FROM outbox WHERE seq=? AND id=?").run(row.seq, row.id);
        } catch { if (!this.closed) this.warn(); }
      }
    }
  }

  private async publish(publisher: Publisher, event: ExternalEvent) {
    const signal = this.stopSignal.signal;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let cancel!: () => void;
    try {
      const expired = new Promise<never>((_, reject) => {
        cancel = () => reject(new Error("事件投递已中止。"));
        signal.addEventListener("abort", cancel, { once: true });
        timeout = setTimeout(cancel, Math.max(1000, this.interval));
      });
      return await Promise.race([publisher.publish(event), expired]);
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener("abort", cancel);
    }
  }

  stop(): void {
    this.closed = true;
    this.stopSignal.abort();
    clearInterval(this.timer);
  }
}
