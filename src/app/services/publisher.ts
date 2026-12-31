import { and, eq, inArray, isNotNull, max, ne } from 'drizzle-orm'

import { BRAND } from '../../brand'
import type { Actor } from '../../core/auth/provider'
import { errMsg, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { type JobRow, NotNow, PermanentError, RetryLater } from '../../core/jobs'
import { shift } from '../../core/time'
import { andList } from '../../core/words'
import { platform } from '../platforms'
import { channels as channelTable, posts, postTargets } from '../schema'
import { auditPost, called, snip, wordsOf } from './audit'
import { waits as waitsForYou } from './by-hand'
import * as channels from './channels'
import { deadLink } from './dead-link'
import * as groups from './groups'
import { lookLater } from './look-again'
import { itemName } from './lost'
import { onceOut } from './once-out'
import { counts, get as getPost, mediaOf, missed, overdue, waitingOn } from './post-list'
import { missingFile, quoting, row as postRow } from './post-rules'
import { notify } from './push'
import { repeatFailed, repeatLater, storyFollows } from './repeat'
import {
  again,
  causeOf,
  isOwnSite,
  LONG_WAIT_MS,
  QUOTE_WAIT,
  type Run,
  sendTo,
  unsure,
  when,
} from './send'
import { queuePaused } from './settings'
import { isLive } from './takedown'

type Post = typeof posts.$inferSelect
type Target = typeof postTargets.$inferSelect

// Posts being published right now: a safety net so two jobs for one post can never send it twice.
const busy = new WeakMap<Instance, Set<string>>()

/** How long a post waits for a page it links to, and how often it looks. */
const PAGE_WAIT_MS = 10 * 60_000
const PAGE_LOOK_MS = 2 * 60_000

/**
 * What a post due now waits for: a page it links to that is not there yet (an article due at the
 * same minute). Its card would be empty for good, and its first readers find nothing.
 */
async function pageToCome(
  inst: Instance,
  post: Post,
  targets: Target[],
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

/**
 * How often a post looks whether one it quotes is out, and how many times: a video can take a while
 * to upload. Counted, as both may be late after the server was off.
 */
const QUOTE_LOOK_MS = 3 * 60_000
const QUOTE_LOOKS = 10

/** True while a channel needs the link of a post that is going out right now. */
function quoteToCome(inst: Instance, post: Post, targets: Target[], job: JobRow) {
  if (post.story || job.waits >= QUOTE_LOOKS) return false
  const now = inst.now()
  return targets.some((tg) => {
    const text = tg.textOverride ?? post.text
    return (
      tg.status === 'pending' &&
      quoting(inst, tg.channelId, text, new Date(0)).late &&
      !quoting(inst, tg.channelId, text, now).late
    )
  })
}

/** The channels of `errors` when nothing at all reached any of `all`, with no part of the post out. */
function unreached(errors: string[], all: number) {
  const names = errors.flatMap((e) => /^([^:]+): Could not reach \S+$/.exec(e)?.[1] ?? [])
  return names.length === all ? names : null
}

/** What went wrong on each channel, a line each. Where none of `all` was reached, it is this server. */
function reasons(errors: string[], all: number) {
  const away = all > 1 && unreached(errors, all)
  return away
    ? `Could not reach ${andList(away)}. Check this server’s internet connection.`
    : errors.join('\n')
}

async function publishOnce(inst: Instance, postId: string, job: JobRow) {
  const post = postRow(inst, postId)
  if (!post || (post.status !== 'scheduled' && post.status !== 'publishing')) return
  // What goes wrong is said in the order the channels have everywhere.
  const order = channels.all(inst).map((c) => c.id)
  const targets = inst.db
    .select()
    .from(postTargets)
    .where(eq(postTargets.postId, postId))
    .all()
    .toSorted((a, b) => order.indexOf(a.channelId) - order.indexOf(b.channelId))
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
      const msg = unsure(names[n], itemName(inst, post, tg, tg.sending), causeOf(inst, post, tg))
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

  if (quoteToCome(inst, post, targets, job)) {
    inst.db
      .update(posts)
      .set({ status: 'scheduled', failReason: QUOTE_WAIT })
      .where(eq(posts.id, postId))
      .run()
    throw new RetryLater(QUOTE_WAIT, QUOTE_LOOK_MS)
  }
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
        body: `${called(inst, post)} ${why}`,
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
  // No try comes after this one to look up a post whose answer was lost.
  const last = job.attempts - job.waits >= job.maxAttempts
  const names = channels.namesOf(
    inst,
    targets.map((t) => t.channelId),
  )
  const run: Run = { inst, post, job, rows, gone, last, t, waits: new Map(), held: new Set() }
  const { waits, held } = run
  // Each channel goes out at once, so a slow one holds up no other.
  // Only one that says where the article is on the person's website goes after that.
  const after = (tg: { channelId: string }) => {
    const c = channels.find(inst, tg.channelId)
    return !post.original && !!c && !!platform(c.platform).original && !isOwnSite(inst, c.id)
  }
  const send = (late: boolean) =>
    Promise.all(
      targets.map(async (tg, n) => {
        if (after(tg) !== late) return
        const site = late && !last && [...waits].find(([id]) => isOwnSite(inst, id))
        if (!site) return sendTo(run, tg, names[n])
        waits.set(tg.channelId, site[1])
        return channels.line(names[n], 'Goes out after the article on your website.')
      }),
    )
  const [first, then] = [await send(false), await send(true)]
  const errors = targets.map((_, n) => first[n] ?? then[n]).filter((e) => e !== undefined)
  // Paused while it waited its turn: it waits as scheduled (it can be edited), and goes on resume.
  if (held.size) {
    inst.db
      .update(posts)
      .set({ status: 'scheduled', failReason: reasons(errors, targets.length) || null })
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
      const { p, on } = outOf(inst, postId)
      if (on.length) auditPost(inst, null, 'post.published', { ...p, channels: on })
      storyFollows(inst, postId, atOnce)
      repeatLater(inst, postId)
    })
    void tellOut(inst, postId).catch((e) => inst.log.warn('push failed', errMsg(e)))
    if (!atOnce) void tellEmpty(inst, postId).catch((e) => inst.log.warn('push failed', errMsg(e)))
    return
  }
  const msg = reasons(errors, targets.length)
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
  // Retrying only helps when some target failed for a reason that can pass; the next try is
  // when the first of them may go. With the internet away a try costs nothing: after a few, it is
  // tried every 5 minutes for the same hour, so the post goes out soon after it is back.
  const tries = job.attempts - job.waits
  const away = tries >= 4 && unreached(errors, targets.length)
  const soonest = away ? 10 * inst.jobs.retryBaseMs : Math.min(...waits.values())
  const nextTry = shift(inst.now(), Math.max(inst.jobs.backoff(tries), soonest))
  // Each long wait has said so itself.
  const said = !waits.size || soonest >= LONG_WAIT_MS
  inst.db
    .update(posts)
    .set({
      status: 'scheduled',
      failReason: said ? msg : again(inst, msg, nextTry),
    })
    .where(eq(posts.id, postId))
    .run()
  throw !waits.size
    ? new PermanentError(msg)
    : soonest
      ? new RetryLater(msg, soonest)
      : new Error(msg)
}

/** A post and the channels it is out on: not those where it waits for the person. */
function outOf(inst: Instance, postId: string) {
  const p = getPost(inst, postId)
  return { p, on: p.targets.filter((t) => !waitsForYou(t)).map((t) => t.channelId) }
}

/** A post is out: for who wants to be there for the first replies, or to share it on. */
async function tellOut(inst: Instance, postId: string) {
  const { p, on } = outOf(inst, postId)
  if (!on.length) return
  await notify(inst, {
    title: `Published on ${andList(channels.namesOf(inst, on))}`,
    body: snip(wordsOf(inst, p)),
    url: inst.url(`?post=${postId}`),
    links: p.targets.flatMap((t) => t.remoteUrl ?? []),
    tag: `out-${postId}`,
    about: 'all',
  })
}

/**
 * The last post of the queue went out, or of a group in it: phones hear of it, so someone who posts
 * at set times can plan the next one.
 */
async function tellEmpty(inst: Instance, postId: string) {
  const { scheduled, publishing, draft } = counts(inst)
  const targets = inst.db
    .select({ id: channelTable.id, times: channelTable.postingTimes })
    .from(postTargets)
    .innerJoin(channelTable, eq(channelTable.id, postTargets.channelId))
    .where(eq(postTargets.postId, postId))
    .all()
  const timed = targets.filter((t) => t.times.length).map((t) => t.id)
  if (!timed.length) return
  if (scheduled || publishing) {
    const waits = new Set(waitingOn(inst))
    const empty = groups
      .list(inst)
      .filter((g) => g.channels.some((id) => timed.includes(id)))
      .filter((g) => !g.channels.some((id) => waits.has(id)))
    if (!empty.length) return
    await notify(inst, {
      title: `The queue for ${andList(empty.map((g) => g.name))} is empty`,
      body: 'The last post scheduled there went out. Write the next one to keep your posting times.',
      url: inst.url('queue'),
      tag: 'queue-empty',
      about: 'news',
    })
    return
  }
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
    body: `${more.length ? `${more.length + 1} posts` : called(inst, first)} came due and ${more.length ? 'were' : 'was'} not published. Resume the queue when you are ready.`,
    url: inst.url('queue'),
    tag: 'queue-held',
  })
  // No phone yet: one that turns notifications on during the pause still hears of it.
  if (told) inst.settings.set('heldTold', pause)
}

/**
 * A post that was going out when the server stopped waits again as scheduled, so while the queue
 * is paused it can still be edited or deleted. Its next try checks what may already be out.
 */
export function putBackPublishing(inst: Instance) {
  inst.db.update(posts).set({ status: 'scheduled' }).where(eq(posts.status, 'publishing')).run()
}

/** What to say of a post that failed: its words, and the channels it failed on. */
export function failedOn(inst: Instance, postId: string) {
  const p = getPost(inst, postId)
  const failed = p.targets.filter((t) => t.status === 'failed').map((t) => t.channelId)
  return { post: called(inst, p), names: channels.namesOf(inst, failed) }
}

/**
 * The person settles a failed post. Where it may be out, they saw it there: it counts as published
 * (`sending` stays, so Delete still says that only they can take it down). Nowhere unsure, but out
 * on some channels (or theirs to post there): nothing more is sent, and it leaves those it never
 * reached.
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
  if (!all.some((t) => isLive(t) || waitsForYou(t)))
    throw new UserError('This post is not out anywhere.', 'CONFLICT')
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
    // One marked by hand has no id here to repost, or to look at.
    for (const t of out)
      if (t.remoteId) onceOut(inst, { postId, channelId: t.channelId }, post, t.publishedAt ?? at)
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
      unsure.length ? `Seen on ${andList(names(out))}` : `Stopped trying ${andList(names(failed))}`,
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
    const p = getPost(inst, postId)
    const out = p.targets.filter((t) => t.status === 'published').map((t) => t.channelId)
    const lines = reason.split('\n')
    if (out.length) lines.unshift(`It is out on ${andList(channels.namesOf(inst, out))}`)
    const said = lines.map((x) => (/[.!?]$/.test(x) ? x : `${x}.`)).join(' ')
    auditPost(inst, null, 'post.failed', p, said)
    repeatFailed(inst, postId)
  })
}
