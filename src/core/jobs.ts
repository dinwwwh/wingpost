import { and, asc, eq, gt, inArray, lt, lte, ne, sql } from 'drizzle-orm'

import type { DB } from './db'
import { errMsg } from './errors'
import type { Logger } from './log'
import { jobs } from './schema'
import { LONGEST_WAIT_MS, shift } from './time'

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

/** Throw from a handler to hand the job back untried (a paused queue): it runs again once it may. */
export class NotNow extends Error {}

/** SQLite-backed job queue: scheduled runs, retries with backoff, dedupe keys. */
export class Jobs {
  private handlers = new Map<string, JobHandler>()
  private timer: ReturnType<typeof setInterval> | null = null
  private inflight = new Set<Promise<void>>()
  /** Running jobs only waiting their turn (see `aside`), by id, with how many waits: they take no slot. */
  private waiting = new Map<number, number>()
  /** Set once a shutdown began: a job whose turn comes now should wait for the next start. */
  draining = false
  /**
   * Whether work may start: not on a full disk, where what it did could not be saved. `again`: a
   * write has just failed, so look afresh.
   */
  ready: (again: boolean) => boolean = () => true
  /** A write failed since the last tick. */
  private trouble = false
  /** Runs whose end could not be saved: due again once writing works, as after a restart. */
  private unsaved = new Set<number>()
  /** The clock at the last tick, to see it jump back. */
  private lastTick = 0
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
        // One asked for meanwhile stays: it comes sooner.
        const next = this.nextRun(kind, ['pending'])
        if (next == null || next > +this.now()) this.queueRun(kind, everyMs)
      }
    })
    this.recurring.push({ kind, everyMs, firstMs })
  }

  /** The next run of a recurring job, `ms` from now. */
  private queueRun(kind: string, ms: number) {
    this.enqueue(kind, {}, { runAt: shift(this.now(), ms), dedupeKey: kind, maxAttempts: 1 })
  }

  /** Runs a recurring job now, not only at its next time. */
  runNow(kind: string) {
    this.queueRun(kind, 0)
  }

  enqueue(
    kind: string,
    payload: unknown,
    opts: { runAt?: Date; maxAttempts?: number; dedupeKey?: string } = {},
  ): number {
    const t = this.now()
    if (!opts.runAt || opts.runAt <= t) this.soon()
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

  /** What a queued job waits for is there: it runs now. */
  hurry(dedupeKey: string) {
    this.db
      .update(jobs)
      .set({ runAt: this.now() })
      .where(and(eq(jobs.dedupeKey, dedupeKey), eq(jobs.status, 'pending')))
      .run()
    this.soon()
  }

  cancel(dedupeKey: string) {
    this.db
      .update(jobs)
      .set({ status: 'cancelled', updatedAt: this.now() })
      .where(and(eq(jobs.dedupeKey, dedupeKey), eq(jobs.status, 'pending')))
      .run()
  }

  /** When the next run of `kind` is due, if one is queued. */
  private nextRun(kind: string, among: JobRow['status'][] = ['pending', 'running']) {
    return this.db
      .select({ at: sql<number | null>`min(${jobs.runAt})` })
      .from(jobs)
      .where(and(eq(jobs.kind, kind), inArray(jobs.status, among)))
      .get()?.at
  }

  /** Jobs that may run at once, so one slow job (a hung platform, a big backup) never holds up a scheduled post. */
  concurrency = 4

  /** A running job waiting on `p` (its turn on a channel) frees its slot meanwhile, once however many it waits on. */
  async aside<T>(jobId: number, p: Promise<T>): Promise<T> {
    this.waiting.set(jobId, (this.waiting.get(jobId) ?? 0) + 1)
    this.soon()
    try {
      return await p
    } finally {
      const n = this.waiting.get(jobId)! - 1
      if (n) this.waiting.set(jobId, n)
      else this.waiting.delete(jobId)
    }
  }

  /** Starts what is due without waiting for the next tick: a job was queued for now, or a slot came free. */
  private soon() {
    if (this.timer) setTimeout(() => this.timer && this.tryTick(), 0)
  }

  private tryTick() {
    try {
      this.tick()
    } catch (e) {
      this.trouble = true
      this.log.error('Could not start due jobs', e)
    }
  }

  /** Claims due jobs into free slots and starts them. */
  tick() {
    const again = this.trouble
    this.trouble = false
    if (!this.ready(again)) return
    if (this.unsaved.size) {
      this.db
        .update(jobs)
        .set({ status: 'pending' })
        .where(and(inArray(jobs.id, [...this.unsaved]), eq(jobs.status, 'running')))
        .run()
      this.unsaved.clear()
    }
    const t = this.now()
    // The clock was set back (NTP after it ran ahead): runs queued by the old time come sooner.
    if (+t < this.lastTick - 60_000) this.catchUp()
    this.lastTick = +t
    const free = this.concurrency - (this.inflight.size - this.waiting.size)
    if (free <= 0) return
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
        .catch((e) => {
          this.log.error(`${job.kind} job could not finish`, e)
          // A full or stuck disk passes; anything else would fail the same way again and again.
          if (!/^(SQLITE_(FULL|IOERR|BUSY)|ENOSPC)/.test(String(e?.code))) return
          this.trouble = true
          this.unsaved.add(job.id)
        })
        .finally(() => {
          this.inflight.delete(run)
          this.soon()
        })
      this.inflight.add(run)
    }
  }

  private async run(job: JobRow) {
    const attempts = job.attempts + 1
    try {
      await this.handlers.get(job.kind)!(job.payload, { ...job, attempts })
    } catch (e) {
      if (!(e instanceof NotNow)) return this.failed(job, attempts, e)
      // Handed back untried: this run does not count, and it keeps its place, so it still goes
      // before work due after it (one held while it waited its turn, and one the pause kept from
      // starting, go in their order).
      this.db
        .update(jobs)
        .set({ status: 'pending', attempts: job.attempts, updatedAt: this.now() })
        .where(eq(jobs.id, job.id))
        .run()
      return
    }
    this.db
      .update(jobs)
      .set({ status: 'done', lastError: null, updatedAt: this.now() })
      .where(eq(jobs.id, job.id))
      .run()
  }

  /** How long a job waits after its try number `tries` failed. */
  backoff = (tries: number) => Math.min(60 * 60_000, this.retryBaseMs * 2 ** (tries - 1))

  private failed(job: JobRow, attempts: number, e: unknown) {
    const msg = errMsg(e)
    // Waiting is not trying: a blip after a few rate-limit waits still gets every try. The waits
    // have their own cap.
    const wait = e instanceof RetryLater
    const tries = attempts - job.waits
    const final =
      e instanceof PermanentError ||
      (wait ? attempts >= job.maxAttempts * 2 : tries >= job.maxAttempts)
    // Told first: after a crash in between, the job runs again, and what it was for is not left
    // waiting for a job that never comes.
    if (final) this.onFailed?.({ ...job, attempts, status: 'failed', lastError: msg }, msg)
    // A rate limit that says when to come back wins over the usual backoff.
    const backoff = Math.max(this.backoff(tries), wait ? e.ms : 0)
    this.db
      .update(jobs)
      .set({
        status: final ? 'failed' : 'pending',
        lastError: msg,
        runAt: shift(this.now(), backoff),
        waits: wait ? job.waits + 1 : job.waits,
        updatedAt: this.now(),
      })
      .where(eq(jobs.id, job.id))
      .run()
    if (wait && !final) this.log.info(`${job.kind} waits`, msg)
    else this.log.warn(`${job.kind} failed${final ? '' : ', will retry'}`, msg)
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

  /**
   * A run queued further off than one interval, or a retry further off than any wait, was set
   * while the clock ran ahead: run it soon.
   */
  private catchUp() {
    this.db
      .update(jobs)
      .set({ runAt: this.now() })
      .where(
        and(
          eq(jobs.status, 'pending'),
          gt(jobs.attempts, 0),
          gt(jobs.runAt, shift(this.now(), LONGEST_WAIT_MS)),
        ),
      )
      .run()
    for (const r of this.recurring) {
      const at = this.nextRun(r.kind)
      if (at == null || at > +this.now() + r.everyMs)
        this.queueRun(r.kind, this.firstRunMs ?? r.firstMs)
    }
  }

  start(intervalMs = 5000) {
    if (this.timer) return
    // Jobs left "running" by a crash become pending again.
    this.db.update(jobs).set({ status: 'pending' }).where(eq(jobs.status, 'running')).run()
    this.onStart?.()
    this.catchUp()
    this.timer = setInterval(() => this.tryTick(), intervalMs)
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** Stops taking new jobs and waits (up to `ms`) for the ones running now, so a shutdown never cuts a publish in half. */
  async drain(ms = 30_000) {
    this.draining = true
    this.stop()
    await Promise.race([Promise.allSettled(this.inflight), Bun.sleep(ms)])
  }
}
