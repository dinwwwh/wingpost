import { and, eq } from 'drizzle-orm'

import type { Instance } from '../../core/instance'
import type { JobRow } from '../../core/jobs'
import { LONGEST_WAIT_MS, shift } from '../../core/time'
import { namedIn } from '../from-channel'
import {
  ApiError,
  AuthExpiredError,
  isRetryable,
  PartGoneError,
  platformFor,
  type Progress,
  said,
} from '../platforms'
import { firstLink } from '../platforms/count'
import { NoDownload } from '../platforms/meta'
import { quotedIn } from '../quotes'
import { posts, postTargets } from '../schema'
import { zoned } from '../time'
import { called } from './audit'
import { noteSpent } from './background'
import { remind } from './by-hand'
import * as channels from './channels'
import { forgetEarly, sentEarly } from './early'
import { noDownload } from './lend'
import {
  dueBeforeRestore,
  find as findLost,
  foundAs,
  itemName,
  itemsOf,
  keyOf,
  mediaFiles,
  partsOf,
  postOn,
} from './lost'
import * as media from './media'
import { onceOut } from './once-out'
import type { mediaOf } from './post-list'
import { lookOf, quoting, shownAs } from './post-rules'
import { notify } from './push'
import { general, queuePaused, tz } from './settings'

type Post = typeof posts.$inferSelect
type Target = typeof postTargets.$inferSelect

/** One try to publish a post, on all its channels at once. */
export type Run = {
  inst: Instance
  post: Post
  job: JobRow
  rows: ReturnType<typeof mediaOf>
  /** Said when a file of the post is no longer there. */
  gone: string
  /** No try comes after this one to look up a post whose answer was lost. */
  last: boolean
  /** When it started. */
  t: Date
  /** How long each channel that can pass with time should wait (0: the usual backoff). */
  waits: Map<string, number>
  /** Channels whose turn came after the queue was paused: nothing went out there. */
  held: Set<string>
}

// What is being sent to each channel. Sends to one channel go one after another, in the order
// their jobs started, so posts caught up after downtime keep their order (a smaller one never jumps ahead).
// A post waiting its turn takes no job slot, so other channels go on meanwhile.
const lanes = new WeakMap<Instance, Map<string, Promise<unknown>>>()
function inLane<T>(
  inst: Instance,
  job: JobRow,
  channelId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const m = lanes.get(inst) ?? lanes.set(inst, new Map()).get(inst)!
  const run = inst.jobs.aside(job.id, m.get(channelId) ?? Promise.resolve()).then(fn)
  const tail = run.catch(() => {})
  m.set(channelId, tail)
  void tail.then(() => m.get(channelId) === tail && m.delete(channelId))
  return run
}

/** The remote id of the post that went out from here with this link, on the platform of `channelId`. */
function sentAs(inst: Instance, link: string | undefined, channelId: string) {
  if (!link) return
  const t = inst.db.select().from(postTargets).where(eq(postTargets.remoteUrl, link)).get()
  return t?.remoteId && lookOf(inst, t.channelId) === lookOf(inst, channelId)
    ? t.remoteId
    : undefined
}

/** As the app shows times: "2:00 PM" today, else "Nov 29, 2:00 PM". */
export function when(inst: Instance, at: Date) {
  const timeZone = tz(inst)
  const today = zoned(at, timeZone).date === zoned(inst.now(), timeZone).date
  return at
    .toLocaleString('en-US', {
      timeZone,
      hour: 'numeric',
      minute: '2-digit',
      ...(today ? {} : { month: 'short', day: 'numeric' }),
    })
    .replace(/\s/g, ' ')
}

/** `why` is left out when the error before it says it already. */
export function unsure(name: string, what: string, why: string) {
  return `Not sure ${name} got ${what}${why}. If you see it on ${name}, mark it as published. If not, use Retry.`
}

/** Why a channel may have it already though nothing says so. */
export const causeOf = (inst: Instance, post: Post, tg: Target) =>
  dueBeforeRestore(inst, post, tg)
    ? ': it may have gone out before the restore'
    : ': the answer never came'

/** What went wrong, and when the next try is, in the person's time zone. A line of its own under several. */
export const again = (inst: Instance, msg: string, at: Date) =>
  `${/[.!?]$/.test(msg) ? msg : `${msg}.`}${msg.includes('\n') ? '\n' : ' '}Trying again at ${when(inst, at)}.`

/** A channel with a long wait of its own (a daily limit) says when it goes on, which is never before the next try. */
export const LONG_WAIT_MS = 10 * 60_000
const next = ({ inst, job, t }: Run, msg: string, ms: number, at = shift(t, ms)) =>
  ms >= LONG_WAIT_MS && job.attempts < 2 * job.maxAttempts
    ? again(
        inst,
        msg,
        new Date(Math.max(+at, +inst.now() + inst.jobs.backoff(job.attempts - job.waits))),
      )
    : msg

/** The channel is a website of the person's own. */
export const isOwnSite = (inst: Instance, channelId: string) =>
  ['wordpress', 'ghost', 'blogger', 'micropub'].includes(lookOf(inst, channelId) ?? '')

/** Where a post is an article on a website of the person's own. */
const onOwnSite = (inst: Instance, postId: string) =>
  inst.db
    .select()
    .from(postTargets)
    .where(and(eq(postTargets.postId, postId), eq(postTargets.status, 'published')))
    .all()
    .find((t) => t.remoteUrl && isOwnSite(inst, t.channelId))?.remoteUrl ?? undefined

export const QUOTE_WAIT = 'Waiting for the post it quotes, which is going out now.'

/** The post has a link on a channel: those that wait for one look again. */
function quotesFollow(inst: Instance, postId: string) {
  const waiting = inst.db
    .select({
      id: posts.id,
      at: posts.scheduledAt,
      text: posts.text,
      own: postTargets.textOverride,
    })
    .from(posts)
    .innerJoin(postTargets, eq(postTargets.postId, posts.id))
    .where(and(eq(posts.status, 'scheduled'), eq(posts.failReason, QUOTE_WAIT)))
    .all()
  // Not one that was given a later time meanwhile.
  for (const { id, at, text, own } of waiting)
    if ((!at || at <= inst.now()) && quotedIn(own ?? text).includes(postId))
      inst.jobs.hurry(`post:${id}`)
}

/** Sends the post to one channel, or what is left of it. Returns what went wrong, if anything. */
export async function sendTo(run: Run, tg: Target, name: string): Promise<string | undefined> {
  const { inst, post, job, rows, gone, last, t, waits, held } = run
  const postId = post.id
  if (tg.status === 'published') return
  const id = tg.channelId
  const r = channels.row(inst, id)
  const p = platformFor(r.platform, post)
  const line = (msg: string) => channels.line(name, msg)
  const { post: mine, rows: own } = postOn(post, rows, id)
  // Failed for good on an earlier try (bad login, rejected post): left alone until Retry or an edit.
  if (tg.status === 'failed') return line(tg.error ?? 'failed')
  const where = and(eq(postTargets.postId, postId), eq(postTargets.channelId, id))
  const set = (v: Partial<typeof postTargets.$inferInsert>) => {
    const now = inst.db.update(postTargets).set(v).where(where).returning().get()
    // It may be out, and only the person can tell: a composer opened before that was known is told
    // the post changed, so saving there is not taken as the go-ahead to send it again.
    if (now?.status === 'failed' && now.sending !== null) changed()
  }
  const changed = () =>
    inst.db.update(posts).set({ updatedAt: inst.now() }).where(eq(posts.id, postId)).run()
  const fail = (msg: string) => {
    set({ status: 'failed', error: msg })
    return line(msg)
  }
  // Stopped before it is sent. One whose answer was lost on the last try may be out already: say
  // so, so Retry is not taken as safe to send again.
  const stop = (msg: string) =>
    fail(
      tg.sending == null
        ? msg
        : `${unsure(name, itemName(inst, post, tg, tg.sending), causeOf(inst, post, tg))} ${msg}`,
    )
  // Turned off since the post was scheduled (or while it waited its turn): nothing goes out there.
  const off = () => stop('Turned off. Turn it on in Settings › Channels, then use Retry.')
  if (!r.enabled) return off()
  if (gone) return stop(gone)
  // Still waiting out a rate limit here: the other channels go on without it.
  if (tg.retryAt && tg.retryAt > t && +tg.retryAt - +t <= LONGEST_WAIT_MS) {
    const ms = +tg.retryAt - +t
    waits.set(id, ms)
    return line(next(run, tg.error ?? 'Waiting for its limit to reset.', ms))
  }
  return inLane(inst, job, id, async () => {
    // Paused, or the server is stopping: nothing new starts, it waits as scheduled.
    if (queuePaused(inst) || inst.jobs.draining) {
      held.add(id)
      return
    }
    // As it is now: turned off, or moved to another account, while this waited its turn.
    const r = channels.row(inst, id)
    if (!r.enabled) return off()
    const ctx = channels.ctxOf(inst, r)
    ctx.wait = (ms) => inst.jobs.aside(job.id, Bun.sleep(ms))
    // What is sent with ctx goes out from the account the channel has now: one it moves to
    // later starts after this.
    const from = inst.now()
    const done = [...(tg.remoteParts ?? [])]
    // Part of a thread went out from the account the channel had before: the rest never goes
    // out from this one (as replies to another account's post). What is out stays, like a removed
    // channel's. Parts sent as messages of their own (a new Discord webhook) reply to nothing.
    if (p.threads !== 'messages' && done.length && channels.fromOther(inst, r, tg)) {
      set({ status: 'published', sending: null, error: null, retryAt: null })
      return
    }
    /** An error after which item `i` may be out all the same. */
    const doubt = (msg: string, i: number) =>
      `${msg.replace(/\.$/, '')}. ${unsure(name, itemName(inst, post, tg, i), '')}`
    // A post it quotes has its link here now: from here on, that is what this channel gets.
    if (!post.story) {
      const words = tg.textOverride ?? post.text
      const { text, late } = quoting(inst, id, words, new Date(0))
      if (late)
        return fail(
          `The post it quotes is not out on ${late}. Publish that one or take its link out, then use Retry.`,
        )
      if (text !== words) {
        const now = { textOverride: text, asSent: tg.asSent || tg.textOverride === null }
        Object.assign(tg, now)
        set(now)
      }
    }
    // Nothing is out: as in Settings now. Else as before, so each try has the same words; only
    // someone named since, in a part still to go out, is added.
    if (tg.sending == null) {
      const { sites, people, linksVia } = general(inst)
      const words = itemsOf(inst, p, mine, { ...tg, sites: [], people: [] }, own.length)
      const now = done.length
        ? { people: namedIn(words, people, tg.people ?? []) }
        : { sites, linksVia, people: namedIn(words, people) }
      Object.assign(tg, now)
      set(now)
    }
    const texts = itemsOf(inst, p, mine, tg, own.length)
    const comment = !!(p.firstComment && post.firstComment?.trim())

    while (tg.sending != null) {
      // The last try sent this item and never heard back (a timeout or a crash): it may be live.
      let found: string | null | undefined
      try {
        found = await findLost(inst, ctx, post, tg, true)
      } catch (e) {
        const why = said(e, ctx.log)
        if (e instanceof AuthExpiredError) channels.markExpired(inst, ctx, why)
        // Not allowed to look (signed out, a permission, no credits left): it stays unknown.
        if (!isRetryable(e)) return fail(doubt(why, tg.sending))
        // The lookup itself failed: look again on the next try.
        const msg = last ? doubt(why, tg.sending) : why
        const ms = (e instanceof ApiError && e.retryAfterMs) || 0
        waits.set(id, ms)
        set({ error: msg, retryAt: ms ? shift(inst.now(), ms) : null })
        return line(msg)
      }
      // Never resend on a guess; Retry is the person's call.
      if (found === undefined)
        return fail(
          tg.error
            ? doubt(tg.error, tg.sending)
            : unsure(name, itemName(inst, post, tg, tg.sending), causeOf(inst, post, tg)),
        )
      if (found) done[tg.sending] = found
      const now = found ? foundAs(inst, post, tg, found, r.accountId) : { sending: null }
      // Until it is sent again, it is as unknown as before.
      if (found || !p.keyed) set(now)
      Object.assign(tg, now)
    }

    const { media: takes } = channels.limitsOf(inst, r, shownAs(mine, own), post)
    let inflight: number | null = null
    // Something was sent with the sign-in in this run (not only parts saved before a restart).
    let sent = false
    let left: string | undefined
    const progress: Progress = {
      done,
      key: (i) => keyOf(post, id, i, texts[i]),
      sending(i) {
        inflight = i
        set({ sending: i, sentAt: (p.keyed && tg.sentAt) || inst.now() })
      },
      created(i, id, note) {
        // An answer with no id: it may be out, but cannot be found or linked to.
        if (!id) throw new Error(`${name} answered without the post's id`)
        sent = true
        inflight = null
        done[i] = id
        // Out here now: a composer opened before is told the post changed, not let to save an
        // edit that this channel never gets.
        if (i === 0) {
          changed()
          // Not one that could not be used: that is still to be deleted there.
          if (progress.early && (progress.early === id || !p.early?.drop))
            forgetEarly(inst, { postId, channelId: r.id })
        }
        set({
          sending: null,
          remoteParts: done,
          remoteId: done[0],
          ...(i === 0 && { publishedAt: from, accountId: r.accountId }),
        })
        if (!note) return
        // Said at once: however the rest goes, this needs a look there.
        if (!left?.includes(note)) left = left ? `${left} ${note}` : line(note)
        inst.audit.add(null, 'post.incomplete', `${line(note)} Post: ${called(inst, post)}`, postId)
        notify(inst, {
          title: 'A post went out incomplete',
          body: `${called(inst, post)}: ${left}`,
          url: inst.url(`?post=${postId}`),
          tag: `note-${postId}`,
        }).catch(() => {})
      },
    }
    try {
      // Photos too big for this channel go out smaller, and without EXIF where it would show.
      const fitted = await media.fitAll(mediaFiles(inst, own), takes)
      const parts = partsOf(inst, p, mine, tg, fitted, own)
      parts[0].quotes = sentAs(inst, firstLink(parts[0].text), id)
      if (p.original && !isOwnSite(inst, id)) parts[0].original ??= onOwnSite(inst, postId)
      if (p.early && !done[0])
        progress.early = await sentEarly(inst, job.id, { postId, channelId: id }, parts[0])
      const res = await p.publish(ctx, parts, progress)
      // Before it counts as published: a crash in between must not lose it.
      onceOut(inst, { postId, channelId: id }, post, tg.publishedAt ?? from)
      // Together: a crash in between must not leave a post waiting that nobody was told of.
      inst.db.transaction(() => {
        set({
          status: 'published',
          sending: null,
          remoteId: res.id,
          remoteUrl: res.url ?? null,
          remoteParts: done,
          error: left ?? null,
          retryAt: null,
          // When its first part went out (on an earlier try, for a thread finished by Retry).
          publishedAt: tg.publishedAt ?? from,
          accountId: tg.publishedAt ? tg.accountId : r.accountId,
        })
        if (res.id === '')
          remind(
            inst,
            { id: postId, text: tg.textOverride ?? post.text, inApp: done.length > 0 },
            id,
          )
      })
      if (res.url) quotesFollow(inst, postId)
      if (sent) channels.worked(inst, id)
    } catch (e) {
      let msg = said(e, ctx.log)
      if (e instanceof NoDownload && noDownload(inst)) e.retryable = true
      // The next try makes a new one, should it be the fault.
      if (progress.early && !p.early?.drop) forgetEarly(inst, { postId, channelId: id })
      // No answer to a create request: it may have gone through. A platform that can look it up
      // settles it on the next try; anywhere else it is never sent again on a guess.
      const lost = inflight !== null && !channels.answered(e)
      const settleLater = lost && !!p.find
      if (lost && (!settleLater || last || !isRetryable(e))) msg = doubt(msg, inflight!)
      if (!lost && inflight !== null) set({ sending: null, ...(p.keyed && { sentAt: null }) })
      if (e instanceof AuthExpiredError) channels.markExpired(inst, ctx, msg)
      noteSpent(inst, ctx, e)
      // A thread that stops partway says which part, and that the parts before it are out.
      // (Telegram sends a caption too long for its files as a message of its own: one part more.)
      const at = done.length
      // The first comment is not a part of the thread.
      const of = Math.max(texts.length - (comment ? 1 : 0), at + 1)
      if (at > 0 && !(e instanceof PartGoneError))
        msg = `${
          comment && at === texts.length - 1
            ? 'The first comment failed (the post is out)'
            : `Part ${at + 1} of ${of} failed (${at === 1 ? 'part 1 is' : `parts 1-${at} are`} out)`
        }: ${msg}`
      // Each channel decides for itself: one that can pass with time stays pending, the rest fail.
      const later = (!lost || settleLater) && isRetryable(e)
      const ms = later && e instanceof ApiError ? (e.retryAfterMs ?? 0) : 0
      // From now, when the platform answered: the run may have started long before.
      const retryAt = shift(inst.now(), ms)
      // Nothing is out: it follows the main text again, which may be changed before the next try.
      set({
        status: later ? 'pending' : 'failed',
        error: msg,
        retryAt: ms ? retryAt : null,
        ...(tg.asSent && !lost && !at && { textOverride: null, asSent: false }),
      })
      if (later) waits.set(id, ms)
      inst.log.warn(`publish ${postId} to ${id} failed`, msg)
      return line(next(run, msg, ms, retryAt))
    }
  })
}
