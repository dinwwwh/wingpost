import { and, eq, inArray, isNotNull, max, ne } from 'drizzle-orm'

import { BRAND } from '../../brand'
import type { Actor } from '../../core/auth/provider'
import { errMsg, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { type JobRow, NotNow, PermanentError, RetryLater } from '../../core/jobs'
import { LONGEST_WAIT_MS, shift } from '../../core/time'
import {
  ApiError,
  AuthExpiredError,
  isRetryable,
  PartGoneError,
  platform,
  type Progress,
  said,
} from '../platforms'
import { firstLink } from '../platforms/count'
import { channels as channelTable, posts, postTargets } from '../schema'
import { zoned } from '../time'
import { auditPost, snip } from './audit'
import * as channels from './channels'
import { deadLink } from './dead-link'
import { lookLater } from './look-again'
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
import { counts, get as getPost, mediaOf, missed, overdue } from './post-list'
import { missingFile, quoting, row as postRow, shownAs } from './post-rules'
import { notify } from './push'
import { repeatFailed, repeatLater, storyFollows } from './repeat'
import { repostLater } from './repost'
import { general, queuePaused, tz } from './settings'
import { isLive } from './takedown'

// Posts being published right now: a safety net so two jobs for one post can never send it twice.
const busy = new WeakMap<Instance, Set<string>>()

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

/** The remote id of the post that went out from here with this link. */
const sentAs = (inst: Instance, link: string | undefined) =>
  link
    ? (inst.db
        .select({ id: postTargets.remoteId })
        .from(postTargets)
        .where(eq(postTargets.remoteUrl, link))
        .get()?.id ?? undefined)
    : undefined

/** How long a post waits for a page it links to, and how often it looks. */
const PAGE_WAIT_MS = 10 * 60_000
const PAGE_LOOK_MS = 2 * 60_000

/**
 * What a post due now waits for: a page it links to that is not there yet (an article due at the
 * same minute). Its card would be empty for good, and its first readers find nothing.
 */
async function pageToCome(
  inst: Instance,
  post: typeof posts.$inferSelect,
  targets: (typeof postTargets.$inferSelect)[],
  job: JobRow,
): Promise<{ wait: string; until: Date } | undefined> {
  const until = shift(post.scheduledAt ?? job.runAt, PAGE_WAIT_MS)
  if (
    (job.payload as { atOnce?: boolean }).atOnce ||
    post.story ||
    inst.now() >= until ||
    targets.some((tg) => tg.status !== 'pending' || tg.sending !== null || tg.remoteParts?.length)
  )
    return
  const link = await deadLink(inst, [
    post.text,
    ...post.thread,
    post.firstComment,
    ...targets.map((t) => t.textOverride),
  ])
  if (link) return { wait: `Waiting for ${link}, which is not there yet.`, until }
}

/** Job handler for "post.publish". Publishes to every target that is not done yet. */
export async function publishPost(inst: Instance, postId: string, job: JobRow) {
  const mine = busy.get(inst) ?? busy.set(inst, new Set()).get(inst)!
  if (mine.has(postId)) return
  mine.add(postId)
  try {
    await publishOnce(inst, postId, job)
  } finally {
    mine.delete(postId)
  }
}

async function publishOnce(inst: Instance, postId: string, job: JobRow) {
  const post = postRow(inst, postId)
  if (!post || (post.status !== 'scheduled' && post.status !== 'publishing')) return
  // Why a channel may have it already though nothing says so.
  const cause = (tg: typeof postTargets.$inferSelect) =>
    dueBeforeRestore(inst, post, tg)
      ? ': it may have gone out before the restore'
      : ': the answer never came'
  const targets = inst.db.select().from(postTargets).where(eq(postTargets.postId, postId)).all()
  // All out before its time (as a restore may find): only finished here, however late.
  if (missed(inst, job.runAt) && targets.some((tg) => tg.status !== 'published')) {
    // A channel it was going out on when the server stopped may have it already: say so there,
    // so Retry is not taken as safe to send again. One with parts out says so, so it is not
    // written again as a new post.
    const names = channels.namesOf(
      inst,
      targets.map((tg) => tg.channelId),
    )
    const lines = [
      `Missed its time (${when(inst, post.scheduledAt ?? job.runAt)}) while ${BRAND.name} was off. Use Retry to post it now, or pick a new time.`,
    ]
    for (const [n, tg] of targets.entries()) {
      const out = tg.remoteParts?.filter(Boolean).length ?? 0
      if (tg.sending == null) {
        if (tg.status !== 'published' && out)
          lines.push(
            `${names[n]}: ${out === 1 ? 'part 1 is' : `parts 1 to ${out} are`} out already; Retry sends the rest.`,
          )
        continue
      }
      const msg = unsure(names[n], itemName(inst, post, tg, tg.sending), cause(tg))
      inst.db
        .update(postTargets)
        .set({ status: 'failed', error: msg })
        .where(and(eq(postTargets.postId, postId), eq(postTargets.channelId, tg.channelId)))
        .run()
      lines.push(`${names[n]}: ${msg}`)
    }
    throw new PermanentError(lines.join('\n'))
  }
  const t = inst.now()
  inst.db
    .update(posts)
    .set({ status: 'publishing', attempts: job.attempts - job.waits, lastTryAt: t })
    .where(eq(posts.id, postId))
    .run()

  const toCome = await pageToCome(inst, post, targets, job)
  if (toCome) {
    const why = `${toCome.wait} The post goes out at ${when(inst, toCome.until)} at the latest.`
    inst.db
      .update(posts)
      .set({ status: 'scheduled', failReason: why })
      .where(eq(posts.id, postId))
      .run()
    // Told once: there is time to correct a mistyped link.
    if (!post.failReason?.startsWith(toCome.wait))
      void notify(inst, {
        title: 'A post waits for its link',
        body: `“${snip(post.text)}” ${why}`,
        url: inst.url(`?post=${postId}`),
        tag: `waits-${postId}`,
      }).catch((e) => inst.log.warn('push failed', errMsg(e)))
    throw new RetryLater(why, PAGE_LOOK_MS)
  }

  const rows = mediaOf(inst, [postId])
  const gone = rows
    .map((m) => missingFile(inst, m))
    .filter(Boolean)
    .join(' ')
  // How long each channel that can pass with time should wait (0: the usual backoff).
  const waits = new Map<string, number>()
  // Channels whose turn came after the queue was paused: nothing went out there.
  const held = new Set<string>()
  // A long wait (a daily limit) says when the next try is (`at`), in the person's time zone.
  const next = (msg: string, ms: number, at = shift(t, ms)) =>
    ms >= 10 * 60_000 && job.attempts < 2 * job.maxAttempts
      ? `${/[.!?]$/.test(msg) ? msg : `${msg}.`} Trying again at ${when(inst, at)}.`
      : msg

  // No try comes after this one to look up a post whose answer was lost.
  const last = job.attempts - job.waits >= job.maxAttempts
  const names = channels.namesOf(
    inst,
    targets.map((t) => t.channelId),
  )
  // Each channel goes out at once, so a slow one holds up no other.
  const one = async (tg: (typeof targets)[number], n: number): Promise<string | undefined> => {
    if (tg.status === 'published') return
    const id = tg.channelId
    const r = channels.row(inst, id)
    const p = platform(r.platform)
    const name = names[n]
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
          : `${unsure(name, itemName(inst, post, tg, tg.sending), cause(tg))} ${msg}`,
      )
    // Turned off since the post was scheduled (or while it waited its turn): nothing goes out there.
    const off = () => stop('Turned off. Turn it on in Settings › Channels, then use Retry.')
    if (!r.enabled) return off()
    if (gone) return stop(gone)
    // Still waiting out a rate limit here: the other channels go on without it.
    if (tg.retryAt && tg.retryAt > t && +tg.retryAt - +t <= LONGEST_WAIT_MS) {
      const ms = +tg.retryAt - +t
      waits.set(id, ms)
      return line(next(tg.error ?? 'Waiting for its limit to reset.', ms))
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
            `The post it quotes is not out on ${name}. Publish that one or take its link out, then use Retry.`,
          )
        if (text !== words) {
          const now = { textOverride: text, asSent: tg.asSent || tg.textOverride === null }
          Object.assign(tg, now)
          set(now)
        }
      }
      // Nothing is out: as in Settings now. Else as before, so each try has the same words.
      if (tg.sending == null && !done.length) {
        tg.sites = general(inst).sites
        set({ sites: tg.sites })
      }
      const texts = itemsOf(p, mine, tg, own.length)
      const comment = !!(p.firstComment && post.firstComment?.trim())

      while (tg.sending != null) {
        // The last try sent this item and never heard back (a timeout or a crash): it may be live.
        let found: string | null | undefined
        try {
          found = await findLost(inst, ctx, post, tg)
        } catch (e) {
          const why = said(e, ctx.log)
          if (e instanceof AuthExpiredError) channels.markExpired(inst, ctx, why)
          // Not allowed to look (signed out, a permission, no credits left): it stays unknown.
          if (!isRetryable(e)) return fail(doubt(why, tg.sending))
          // The lookup itself failed: look again on the next try.
          const msg = last ? doubt(why, tg.sending) : why
          waits.set(id, 0)
          set({ error: msg })
          return line(msg)
        }
        // Never resend on a guess; Retry is the person's call.
        if (found === undefined)
          return fail(
            tg.error
              ? doubt(tg.error, tg.sending)
              : unsure(name, itemName(inst, post, tg, tg.sending), cause(tg)),
          )
        if (found) done[tg.sending] = found
        const now = found ? foundAs(inst, post, tg, found, r.accountId) : { sending: null }
        set(now)
        Object.assign(tg, now)
      }

      const { media: takes } = channels.limitsOf(inst, r, shownAs(mine, own))
      let inflight: number | null = null
      // Something was sent with the sign-in in this run (not only parts saved before a restart).
      let sent = false
      let left: string | undefined
      const progress: Progress = {
        done,
        key: (i) => keyOf(post, id, i, texts[i]),
        sending(i) {
          inflight = i
          set({ sending: i, sentAt: inst.now() })
        },
        created(i, id, note) {
          // An answer with no id: it may be out, but cannot be found or linked to.
          if (!id) throw new Error(`${name} answered without the post's id`)
          sent = true
          inflight = null
          done[i] = id
          // Out here now: a composer opened before is told the post changed, not let to save an
          // edit that this channel never gets.
          if (i === 0) changed()
          set({
            sending: null,
            remoteParts: done,
            remoteId: done[0],
            ...(i === 0 && { publishedAt: from, accountId: r.accountId }),
          })
          if (!note) return
          // Said at once: however the rest goes, this needs a look there.
          left = line(note)
          inst.audit.add(null, 'post.incomplete', `${left} Post: “${snip(post.text)}”`, postId)
          notify(inst, {
            title: 'A post went out incomplete',
            body: left,
            url: inst.url(`?post=${postId}`),
            tag: `note-${postId}`,
          }).catch(() => {})
        },
      }
      try {
        // Photos too big for this channel go out smaller, and without EXIF where it would show.
        const files = mediaFiles(inst, own)
        const fitted = takes.byUrl
          ? files
          : await Promise.all(files.map((f) => media.fit(f, takes)))
        const parts = partsOf(p, mine, tg, fitted, own)
        parts[0].quotes = sentAs(inst, firstLink(parts[0].text))
        const res = await p.publish(ctx, parts, progress)
        // Before it counts as published: a crash in between must not lose it.
        repostLater(inst, { postId, channelId: id }, post.repost, tg.publishedAt ?? from)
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
        if (sent) channels.worked(inst, id)
      } catch (e) {
        let msg = said(e, ctx.log)
        // No answer to a create request: it may have gone through. A platform that can look it up
        // settles it on the next try; anywhere else it is never sent again on a guess.
        const lost = inflight !== null && !channels.answered(e)
        const settleLater = lost && !!p.find
        if (lost && (!settleLater || last || !isRetryable(e))) msg = doubt(msg, inflight!)
        if (!lost && inflight !== null) set({ sending: null })
        if (e instanceof AuthExpiredError) channels.markExpired(inst, ctx, msg)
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
        const again = (!lost || settleLater) && isRetryable(e)
        const ms = again && e instanceof ApiError ? (e.retryAfterMs ?? 0) : 0
        // From now, when the platform answered: the run may have started long before.
        const retryAt = shift(inst.now(), ms)
        // Nothing is out: it follows the main text again, which may be changed before the next try.
        set({
          status: again ? 'pending' : 'failed',
          error: msg,
          retryAt: ms ? retryAt : null,
          ...(tg.asSent && !lost && !at && { textOverride: null, asSent: false }),
        })
        if (again) waits.set(id, ms)
        inst.log.warn(`publish ${postId} to ${id} failed`, msg)
        // The queue waits its usual time too, unless this was the last try.
        const usual = again && !last ? inst.jobs.backoff(job.attempts - job.waits) : 0
        const wait = Math.max(ms, usual)
        return line(next(msg, wait, shift(inst.now(), wait)))
      }
    })
  }
  const errors = (await Promise.all(targets.map((t, n) => one(t, n)))).filter(
    (e) => e !== undefined,
  )
  // Paused while it waited its turn: it waits as scheduled (it can be edited), and goes on resume.
  if (held.size) {
    inst.db
      .update(posts)
      .set({ status: 'scheduled', failReason: errors.join('\n') || null })
      .where(eq(posts.id, postId))
      .run()
    throw new NotNow('The queue is paused.')
  }

  if (!errors.length) {
    const atOnce = !!(job.payload as { atOnce?: boolean }).atOnce
    // All of it or nothing, so a crash in between never ends a post that repeats.
    inst.db.transaction((tx) => {
      // When the last channel got it: one found there later went out before now.
      const { at } = tx
        .select({ at: max(postTargets.publishedAt) })
        .from(postTargets)
        .where(eq(postTargets.postId, postId))
        .get()!
      tx.update(posts)
        .set({ status: 'published', publishedAt: at ?? inst.now(), failReason: null })
        .where(eq(posts.id, postId))
        .run()
      auditPost(inst, null, 'post.published', getPost(inst, postId))
      storyFollows(inst, postId, atOnce)
      repeatLater(inst, postId)
    })
    void tellOut(inst, postId).catch((e) => inst.log.warn('push failed', errMsg(e)))
    if (!atOnce) void tellEmpty(inst, postId).catch((e) => inst.log.warn('push failed', errMsg(e)))
    return
  }
  const msg = errors.join('\n')
  // On the last try a channel that only had a blip is done; one waiting out a known reset (a rate
  // limit) waits on, so a quick retry elsewhere never uses up its tries.
  if (last && [...waits.values()].some(Boolean)) {
    const blips = [...waits].filter(([, ms]) => !ms).map(([id]) => id)
    for (const id of blips) waits.delete(id)
    inst.db
      .update(postTargets)
      .set({ status: 'failed' })
      .where(and(eq(postTargets.postId, postId), inArray(postTargets.channelId, blips)))
      .run()
  }
  inst.db
    .update(posts)
    .set({ status: 'scheduled', failReason: msg })
    .where(eq(posts.id, postId))
    .run()
  // Retrying only helps when some target failed for a reason that can pass; the next try is
  // when the first of them may go.
  const soonest = Math.min(...waits.values())
  throw !waits.size
    ? new PermanentError(msg)
    : soonest
      ? new RetryLater(msg, soonest)
      : new Error(msg)
}

/** A post is out: for who wants to be there for the first replies, or to share it on. */
function tellOut(inst: Instance, postId: string) {
  const p = getPost(inst, postId)
  return notify(inst, {
    title: `Published on ${new Intl.ListFormat('en').format(channels.namesOf(inst, p.channels))}`,
    body: snip(p.text || (p.story ? 'Story' : '')),
    url: inst.url(`?post=${postId}`),
    links: p.targets.flatMap((t) => t.remoteUrl ?? []),
    tag: `out-${postId}`,
    about: 'all',
  })
}

/**
 * The last post of the queue went out: phones hear of it, so someone who posts at set times can
 * plan the next one.
 */
async function tellEmpty(inst: Instance, postId: string) {
  const { scheduled, publishing, draft } = counts(inst)
  if (scheduled || publishing) return
  const targets = inst.db
    .select({ times: channelTable.postingTimes })
    .from(postTargets)
    .innerJoin(channelTable, eq(channelTable.id, postTargets.channelId))
    .where(eq(postTargets.postId, postId))
    .all()
  if (!targets.some((t) => t.times.length)) return
  await notify(inst, {
    title: 'Your queue is empty',
    body: `Your last scheduled post went out. ${
      draft
        ? `${draft === 1 ? '1 draft is' : `${draft} drafts are`} waiting to be scheduled.`
        : 'Write the next one to keep your posting times.'
    }`,
    url: inst.url(draft ? 'queue?filter=draft' : 'queue'),
    tag: 'queue-empty',
    about: 'news',
  })
}

/**
 * A post came due while the queue is paused: phones hear of it, once per pause, so a pause someone
 * forgot (or the one after a restore) does not stop everything in silence.
 */
export async function tellHeld(inst: Instance) {
  const pause = inst.settings.get('queuePausedAt', 0)
  if (!queuePaused(inst) || inst.settings.get('heldTold', 0) === pause) return
  // Publish now has said so already.
  const [first, ...more] = overdue(inst).filter((p) => !(p.job as { atOnce?: boolean }).atOnce)
  if (!first) return
  const told = await notify(inst, {
    title: 'The queue is paused',
    body: `${more.length ? `${more.length + 1} posts` : `“${snip(first.text)}”`} came due and ${more.length ? 'were' : 'was'} not published. Resume the queue when you are ready.`,
    url: inst.url('queue'),
    tag: 'queue-held',
  })
  // No phone yet: one that turns notifications on during the pause still hears of it.
  if (told) inst.settings.set('heldTold', pause)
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
function unsure(name: string, what: string, why: string) {
  return `Not sure ${name} got ${what}${why}. If you see it on ${name}, mark it as published. If not, use Retry.`
}

/**
 * A post that was going out when the server stopped waits again as scheduled, so while the queue
 * is paused it can still be edited or deleted. Its next try checks what may already be out.
 */
export function putBackPublishing(inst: Instance) {
  inst.db.update(posts).set({ status: 'scheduled' }).where(eq(posts.status, 'publishing')).run()
}

/** Names of the channels a post failed on. */
export function failedOn(inst: Instance, postId: string): string[] {
  const rows = inst.db
    .select({ id: postTargets.channelId })
    .from(postTargets)
    .where(and(eq(postTargets.postId, postId), eq(postTargets.status, 'failed')))
    .all()
  return channels.namesOf(
    inst,
    rows.map((r) => r.id),
  )
}

/**
 * The person settles a failed post. Where it may be out, they saw it there: it counts as published
 * (`sending` stays, so Delete still says that only they can take it down). Nowhere unsure, but out
 * on some channels: nothing more is sent, and it leaves those it never reached.
 */
export function markPublished(inst: Instance, actor: Actor, postId: string) {
  const post = postRow(inst, postId)
  const all = inst.db.select().from(postTargets).where(eq(postTargets.postId, postId)).all()
  const failed = all.filter((t) => t.status !== 'published')
  const unsure = failed.filter((t) => t.sending !== null)
  const out = unsure.length ? unsure : failed.filter(isLive)
  const left = failed.filter((t) => !out.includes(t))
  // Tried again meanwhile, in another window.
  if (post?.status !== 'failed')
    throw new UserError('This post is no longer failed. Open it again.', 'CONFLICT')
  if (!all.some(isLive)) throw new UserError('This post is not out anywhere.', 'CONFLICT')
  const names = (ts: typeof all) =>
    channels.namesOf(
      inst,
      ts.map((t) => t.channelId),
    )
  // When it was sent: it may have been moved to a later time since.
  const at = out.find((t) => t.sentAt)?.sentAt ?? post.scheduledAt ?? inst.now()
  const target = (t: (typeof all)[number]) =>
    and(eq(postTargets.postId, postId), eq(postTargets.channelId, t.channelId))
  inst.db.transaction((tx) => {
    for (const t of out)
      tx.update(postTargets)
        .set({
          status: 'published',
          // What never went out there is still said.
          ...(unsure.length && { error: null }),
          publishedAt: t.publishedAt ?? t.sentAt ?? at,
          accountId: t.accountId ?? channels.find(inst, t.channelId)?.accountId,
        })
        .where(target(t))
        .run()
    // One marked by hand has no id here to repost.
    for (const t of out)
      if (t.remoteId)
        repostLater(inst, { postId, channelId: t.channelId }, post.repost, t.publishedAt ?? at)
    const on = names(left)
    const done = !unsure.length || !left.length
    tx.update(posts)
      .set({
        updatedAt: inst.now(),
        ...(done
          ? { status: 'published', publishedAt: at, failReason: null }
          : {
              failReason: left
                .map((t, n) => channels.line(on[n], t.error ?? 'Not sent.'))
                .join('\n'),
            }),
      })
      .where(eq(posts.id, postId))
      .run()
    // Later ones still go to every channel.
    if (done) {
      storyFollows(inst, postId, true)
      repeatLater(inst, postId)
    }
    if (!unsure.length) for (const t of left) tx.delete(postTargets).where(target(t)).run()
    auditPost(
      inst,
      actor,
      'post.seen',
      getPost(inst, postId),
      unsure.length
        ? `Seen on ${names(out).join(', ')}`
        : `Stopped trying ${names(failed).join(', ')}`,
    )
  })
  return getPost(inst, postId)
}

/** Called when the job gives up: the post shows as failed with the reason. */
export function markFailed(inst: Instance, postId: string, reason: string) {
  const maybeOut = and(eq(postTargets.postId, postId), isNotNull(postTargets.sending))
  inst.db.transaction((tx) => {
    tx.update(postTargets)
      .set({ status: 'failed' })
      .where(and(eq(postTargets.postId, postId), eq(postTargets.status, 'pending')))
      .run()
    const unsure = !!tx.select().from(postTargets).where(maybeOut).get()
    const r = tx
      .update(posts)
      .set({
        status: 'failed',
        failReason: reason,
        // One that may be out is looked at first, as above.
        ...(unsure && { updatedAt: inst.now() }),
      })
      .where(and(eq(posts.id, postId), ne(posts.status, 'published')))
      .returning({ id: posts.id })
      .get()
    if (!r) return
    if (unsure) lookLater(inst, postId)
    auditPost(inst, null, 'post.failed', getPost(inst, postId), reason.split('\n')[0].slice(0, 200))
    repeatFailed(inst, postId)
  })
}
