import type { Database } from "bun:sqlite";

export type JobHandler = (payload: any, job: JobRow) => Promise<void>;
export type JobRow = {
  id: number; kind: string; payload: string; run_at: number; attempts: number; max_attempts: number;
  status: "pending" | "running" | "done" | "failed" | "cancelled"; last_error: string | null; dedupe_key: string | null;
};

/** Thrown by a handler to stop retries (e.g. bad credentials). */
export class PermanentError extends Error {}

/** SQLite-backed job queue: scheduled runs, retries with backoff, dedupe keys. */
export class Jobs {
  private handlers = new Map<string, JobHandler>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = 0;
  onFinal?: (job: JobRow, error: string | null) => void;

  /** First retry delay; doubles each attempt. */
  retryBaseMs = 30_000;
  constructor(private db: Database, private now: () => number = Date.now) {}

  handle(kind: string, fn: JobHandler) { this.handlers.set(kind, fn); }

  enqueue(kind: string, payload: unknown, opts: { runAt?: number; maxAttempts?: number; dedupeKey?: string } = {}): number {
    const t = this.now();
    if (opts.dedupeKey) {
      this.db.query("DELETE FROM jobs WHERE dedupe_key = ? AND status IN ('pending','failed','done','cancelled')").run(opts.dedupeKey);
    }
    const r = this.db.query("INSERT INTO jobs (kind, payload, run_at, max_attempts, dedupe_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(kind, JSON.stringify(payload), opts.runAt ?? t, opts.maxAttempts ?? 5, opts.dedupeKey ?? null, t, t);
    return Number(r.lastInsertRowid);
  }

  cancel(dedupeKey: string) {
    this.db.query("UPDATE jobs SET status = 'cancelled', updated_at = ? WHERE dedupe_key = ? AND status = 'pending'").run(this.now(), dedupeKey);
  }

  get(id: number) { return this.db.query<JobRow, [number]>("SELECT * FROM jobs WHERE id = ?").get(id); }

  /** Runs every due job once. Returns how many ran. */
  async tick(): Promise<number> {
    const t = this.now();
    const due = this.db.query<JobRow, [number, number]>(
      "SELECT * FROM jobs WHERE status = 'pending' AND run_at <= ? AND (locked_until IS NULL OR locked_until < ?) ORDER BY run_at LIMIT 20").all(t, t);
    let n = 0;
    for (const job of due) {
      const fn = this.handlers.get(job.kind);
      if (!fn) continue;
      const claimed = this.db.query("UPDATE jobs SET status = 'running', locked_until = ?, attempts = attempts + 1, updated_at = ? WHERE id = ? AND status = 'pending'")
        .run(t + 5 * 60_000, t, job.id);
      if (claimed.changes === 0) continue;
      n++;
      const attempts = job.attempts + 1;
      try {
        await fn(JSON.parse(job.payload), { ...job, attempts });
        this.db.query("UPDATE jobs SET status = 'done', last_error = NULL, locked_until = NULL, updated_at = ? WHERE id = ?").run(this.now(), job.id);
        this.onFinal?.({ ...job, attempts, status: "done" }, null);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const final = e instanceof PermanentError || attempts >= job.max_attempts;
        const backoff = Math.min(60 * 60_000, this.retryBaseMs * 2 ** (attempts - 1));
        this.db.query("UPDATE jobs SET status = ?, last_error = ?, run_at = ?, locked_until = NULL, updated_at = ? WHERE id = ?")
          .run(final ? "failed" : "pending", msg, this.now() + backoff, this.now(), job.id);
        if (final) this.onFinal?.({ ...job, attempts, status: "failed", last_error: msg }, msg);
      }
    }
    return n;
  }

  start(intervalMs = 5000) {
    if (this.timer) return;
    // Jobs left "running" by a crash become pending again.
    this.db.query("UPDATE jobs SET status = 'pending', locked_until = NULL WHERE status = 'running'").run();
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running++;
      this.tick().catch((e) => console.error("[jobs]", e)).finally(() => this.running--);
    }, intervalMs);
  }

  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }
}
