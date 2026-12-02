import { and, asc, eq, inArray, lt, lte, ne, sql } from 'drizzle-orm'

import type { DB } from './db'
import { errMsg } from './errors'
import type { Logger } from './log'
import { jobs } from './schema'
import { shift } from './time'

export type JobRow = typeof jobs.$inferSelect
type JobHandler = (payload: any, job: JobRow) => Promise<void>

/** Thrown by a handler to stop retries (e.g. bad credentials). */
export class PermanentError extends Error {}
/**
 * Throw from a handler to try again no sooner than `ms` from now (a rate limit that says when).
 * Waiting is not trying, so a job doing this gets twice its usual runs.
 */
export class RetryLater extends Error {
  constructor(
    message: string,
    readonly ms: number,
  ) {
    super(message)
  }
}

/** SQLite-backed job queue: scheduled runs, retries with backoff, dedupe keys. */
export class Jobs {
  private handlers = new Map<string, JobHandler>()
  private timer: ReturnType<typeof setInterval> | null = null
  private inflight = new Set<Promise<void>>()
  /** Called once a job has failed for good. */
  onFailed?: (job: JobRow, error: string) => void
  /** Runs when the server starts taking jobs, after a crash's running jobs are put back. */
  onStart?: () => void

  /** First retry delay; doubles each attempt. */
  retryBaseMs = 30_000
  /** When set, every recurring job first runs this soon after start (tests only). */
  firstRunMs?: number
  constructor(
    private db: DB,
    private now: () => Date,
    private log: Logger,
  ) {}

  handle(kind: string, fn: JobHandler) {
    this.handlers.set(kind, fn)
  }

  private held = new Map<string, () => boolean>()

  /** Jobs of this kind wait while `when()` is true (a paused queue), and run once it is false. */
  hold(kind: string, when: () => boolean) {
    this.held.set(kind, when)
  }

  private recurring: { kind: string; everyMs: number; firstMs: number }[] = []

  /**
   * Runs `fn` every `everyMs`, the first time `firstMs` after `start()` (so only a running server
   * does it, never a one-off command). The next run is queued even when this one fails.
   */
  every(kind: string, everyMs: number, firstMs: number, fn: () => Promise<void>) {
    this.handle(kind, async () => {
      try {
        await fn()
      } finally {
        this.queueRun(kind, everyMs)
      }
    })
    this.recurring.push({ kind, everyMs, firstMs })
  }

  /** The next run of a recurring job, `ms` from now. */
  private queueRun(kind: string, ms: number) {
    this.enqueue(kind, {}, { runAt: shift(this.now(), ms), dedupeKey: kind, maxAttempts: 1 })
  }

  enqueue(
    kind: string,
    payload: unknown,
    opts: { runAt?: Date; maxAttempts?: number; dedupeKey?: string } = {},
  ): number {
    const t = this.now()
    // One write to disk for the whole change.
    return this.db.transaction((tx) => {
      if (opts.dedupeKey) {
        tx.delete(jobs)
          .where(and(eq(jobs.dedupeKey, opts.dedupeKey), ne(jobs.status, 'running')))
          .run()
        // A running job (often the caller itself, queueing its next run) hands its key to the new one.
        tx.update(jobs).set({ dedupeKey: null }).where(eq(jobs.dedupeKey, opts.dedupeKey)).run()
      }
      return tx
        .insert(jobs)
        .values({
          kind,
          payload,
          runAt: opts.runAt ?? t,
          maxAttempts: opts.maxAttempts ?? 5,
          dedupeKey: opts.dedupeKey ?? null,
          createdAt: t,
          updatedAt: t,
        })
        .returning({ id: jobs.id })
        .get().id
    })
  }

  cancel(dedupeKey: string) {
    this.db
      .update(jobs)
      .set({ status: 'cancelled', updatedAt: this.now() })
      .where(and(eq(jobs.dedupeKey, dedupeKey), eq(jobs.status, 'pending')))
      .run()
  }

  /** When the next run of `kind` is due, if one is queued. */
  private nextRun(kind: string) {
    return this.db
      .select({ at: sql<number | null>`min(${jobs.runAt})` })
      .from(jobs)
      .where(and(eq(jobs.kind, kind), inArray(jobs.status, ['pending', 'running'])))
      .get()?.at
  }

  /** Jobs that may run at once, so one slow job (a hung platform, a big backup) never holds up a scheduled post. */
  concurrency = 4

  /** Claims due jobs into free slots and starts them. */
  tick() {
    const free = this.concurrency - this.inflight.size
    if (free <= 0) return
    const t = this.now()
    const kinds = [...this.handlers.keys()].filter((k) => !this.held.get(k)?.())
    if (!kinds.length) return
    const due = this.db
      .select()
      .from(jobs)
      .where(and(eq(jobs.status, 'pending'), lte(jobs.runAt, t), inArray(jobs.kind, kinds)))
      .orderBy(asc(jobs.runAt), asc(jobs.id))
      .limit(free)
      .all()
    for (const job of due) {
      // Claim it: only one runner wins the pending -> running change.
      const claimed = this.db
        .update(jobs)
        .set({
          status: 'running',
          attempts: sql`${jobs.attempts} + 1`,
          updatedAt: t,
        })
        .where(and(eq(jobs.id, job.id), eq(jobs.status, 'pending')))
        .returning({ id: jobs.id })
        .get()
      if (!claimed) continue
      const run = this.run(job)
        .catch((e) => this.log.error(`${job.kind} job could not finish`, e))
        .finally(() => this.inflight.delete(run))
      this.inflight.add(run)
    }
  }

  private async run(job: JobRow) {
    const attempts = job.attempts + 1
    try {
      await this.handlers.get(job.kind)!(job.payload, { ...job, attempts })
      this.db
        .update(jobs)
        .set({ status: 'done', lastError: null, updatedAt: this.now() })
        .where(eq(jobs.id, job.id))
        .run()
    } catch (e) {
      const msg = errMsg(e)
      const final =
        e instanceof PermanentError ||
        attempts >= job.maxAttempts * (e instanceof RetryLater ? 2 : 1)
      // A rate limit that says when to come back wins over the usual backoff.
      const backoff = Math.max(
        Math.min(60 * 60_000, this.retryBaseMs * 2 ** (attempts - 1)),
        e instanceof RetryLater ? e.ms : 0,
      )
      this.db
        .update(jobs)
        .set({
          status: final ? 'failed' : 'pending',
          lastError: msg,
          runAt: shift(this.now(), backoff),
          updatedAt: this.now(),
        })
        .where(eq(jobs.id, job.id))
        .run()
      this.log.warn(`${job.kind} failed${final ? '' : ', will retry'}`, msg)
      if (final) this.onFailed?.({ ...job, attempts, status: 'failed', lastError: msg }, msg)
    }
  }

  /** Removes finished jobs older than a week: nothing reads them, and every backup copies them. */
  prune() {
    this.db
      .delete(jobs)
      .where(
        and(
          inArray(jobs.status, ['done', 'failed', 'cancelled']),
          lt(jobs.updatedAt, shift(this.now(), -7 * 86400_000)),
        ),
      )
      .run()
  }

  start(intervalMs = 5000) {
    if (this.timer) return
    // Jobs left "running" by a crash become pending again.
    this.db.update(jobs).set({ status: 'pending' }).where(eq(jobs.status, 'running')).run()
    this.onStart?.()
    // A run queued further off than one interval was set while the clock ran ahead: run it soon.
    for (const r of this.recurring) {
      const at = this.nextRun(r.kind)
      if (at == null || at > +this.now() + r.everyMs)
        this.queueRun(r.kind, this.firstRunMs ?? r.firstMs)
    }
    this.timer = setInterval(() => {
      try {
        this.tick()
      } catch (e) {
        this.log.error('Could not start due jobs', e)
      }
    }, intervalMs)
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** Stops taking new jobs and waits (up to `ms`) for the ones running now, so a shutdown never cuts a publish in half. */
  async drain(ms = 30_000) {
    this.stop()
    await Promise.race([Promise.allSettled(this.inflight), Bun.sleep(ms)])
  }
}
