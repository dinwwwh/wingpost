import { and, eq, inArray, isNotNull, isNull, like, ne, notInArray, sql } from 'drizzle-orm'

import { BRAND } from '../../brand'
import type { Actor } from '../../core/auth/provider'
import { newId } from '../../core/auth/tokens'
import { UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { fetchPublic } from '../../core/public-fetch'
import { allows, type Scope } from '../../core/scopes'
import { shift } from '../../core/time'
import { platform, platformFor } from '../platforms'
import { cut, filesPerPart, onChannel, textFor } from '../platforms/count'
import { type LinkCard, loadCard } from '../platforms/link-card'
import { type Before, postMedia, posts, type PostStatus, postTargets } from '../schema'
import { agentWrote, auditPost } from './audit'
import * as channels from './channels'
import * as labels from './labels'
import * as lost from './lost'
import { get, mediaOf, must, type PostDTO, type PostRow } from './post-list'
import { problems } from './post-problems'
import {
  LISTS,
  mediaRows,
  NOT_IN_LIBRARY,
  once,
  OPTIONS,
  outOn,
  quoting,
  row,
  type SaveInput,
  someOut,
  toFit,
} from './post-rules'
import { queuePaused } from './settings'
import { inLine, minute, nextSlot, ownSlots } from './slots'
import * as takedown from './takedown'

type TargetRow = typeof postTargets.$inferSelect

const busy = () => new UserError('This post is being published right now.', 'CONFLICT')
const deleting = () => new UserError('This post is being deleted.', 'CONFLICT')
/** Out already, going out right now, or being taken down: it cannot be changed any more. */
const isOut = (s: PostStatus) => s === 'published' || s === 'publishing' || s === 'deleting'
/** Earlier than a minute ago (a minute of slack for a slow click). */
const inPast = (inst: Instance, at: Date) => at < shift(inst.now(), -60_000)

/** Draft access may change only drafts. Returns the post. */
export function changeable(inst: Instance, scope: Scope, id: string, verb: string) {
  const p = get(inst, id)
  if (!allows(scope, 'write') && p.status !== 'draft')
    throw new UserError(`Draft access can only ${verb} drafts.`, 'FORBIDDEN')
  return p
}

const CHANGED = '|changed'
/** The key of a post changed without one (by an agent): the composer's save sent again finds it changed. */
export const changedKey = (key: string | null) =>
  key && !key.endsWith(CHANGED) ? key + CHANGED : key
const changedSince = () =>
  new UserError(
    'This post changed since you opened it. Copy your text, then close it and open it again.',
    'CONFLICT',
  )

/** The post a save with this key made, if any (also when it was changed since without a key). */
export const byKey = (inst: Instance, key: string | undefined) =>
  key
    ? inst.db
        .select()
        .from(posts)
        .where(inArray(posts.saveKey, [key, key + CHANGED]))
        .get()
    : undefined

/** Which files a post has, on which of its thread posts, and which channels do not get them. */
const places = (files: { id: string; part?: number; skip?: string[] }[] = []) =>
  files.map((m) => [m.id, m.part ?? 0, ...(m.skip ?? []).toSorted()].join(' '))

/** True when `input` asks for what post `id` already holds, on the channels it is not out on yet. */
function sameAs(inst: Instance, id: string, input: SaveInput) {
  const was = get(inst, id)
  const out = outOn(inst, id)
  if (input.labels) input = { ...input, labels: labels.spelled(inst, input.labels) }
  const json = (x: unknown) => JSON.stringify(x)
  return (
    input.text === was.text &&
    (input.story ?? was.story) === was.story &&
    OPTIONS.every((k) => input[k] === undefined || json(input[k]) === json(was[k])) &&
    json(input.thread ?? []) === json(was.thread) &&
    json(input.channels.toSorted()) === json(was.channels.toSorted()) &&
    (input.firstComment?.trim() ? input.firstComment : null) === was.firstComment &&
    json(places(input.media)) === json(places(was.media)) &&
    input.channels.every(
      (ch) => out.has(ch) || (input.overrides?.[ch] ?? null) === (was.overrides[ch] ?? null),
    )
  )
}

/** A draft that `input` would leave as it is: the same content, planned time and alt text. */
function unchanged(inst: Instance, id: string, input: SaveInput) {
  const was = get(inst, id)
  return (
    was.status === 'draft' &&
    (input.scheduledAt?.getTime() ?? null) === (was.scheduledAt?.getTime() ?? null) &&
    (input.media ?? []).every((m, i) => m.alt == null || m.alt === was.media[i]?.alt) &&
    sameAs(inst, id, input)
  )
}

/**
 * An agent's change keeps the words the person had, so they can put them back. The person's next
 * save forgets them. An agent that changes only its own words keeps none.
 */
export function keepBefore(inst: Instance, actor: Actor, was: PostDTO, p: PostDTO): PostDTO {
  const words = ({ text, thread, overrides, firstComment }: Omit<Before, 'by'>) => ({
    text,
    thread,
    overrides,
    firstComment,
  })
  const old = was.before ?? was
  const kept =
    actor.kind === 'token' &&
    (was.before || !agentWrote(inst, was.id)) &&
    JSON.stringify(words(old)) !== JSON.stringify(words(p))
  const before = kept ? { ...words(old), by: actor.name } : null
  if (!before && !was.before) return p
  inst.db.update(posts).set({ before }).where(eq(posts.id, p.id)).run()
  return { ...p, before }
}

/** Saves a post for `actor` and logs it. Draft access keeps to drafts. */
export function save(inst: Instance, actor: Actor, input: SaveInput): PostDTO {
  if (input.action !== 'draft' && !allows(actor.scope, 'write'))
    throw new UserError('This session can save drafts only.', 'FORBIDDEN')
  // Sent again after its answer was lost: it changes what the first one saved, and a post that
  // went out meanwhile is left as it is.
  const again = byKey(inst, input.key)
  if (again && input.id && input.id !== again.id)
    throw new UserError('That save key belongs to another post. Use a new one.', 'CONFLICT')
  if (again) {
    if (again.status === 'deleting') throw deleting()
    if (again.status === 'publishing' || again.status === 'published' || someOut(inst, again.id)) {
      // The same save again: done. A change made after the lost answer never goes in (a channel,
      // a version, the comment or the files too).
      if (input.action !== 'draft' && sameAs(inst, again.id, input)) return get(inst, again.id)
      throw new UserError(
        'This post went out meanwhile, as it was before your change. Copy your text, then close it and open it again.',
        'CONFLICT',
      )
    }
    // Changed by someone else since (an agent): not written over.
    if (again.saveKey !== input.key) throw changedSince()
    input = { ...input, id: again.id, updatedAt: undefined }
  }
  if (input.id) changeable(inst, actor.scope, input.id, 'change')
  // A draft saved again as it is: nothing is written or logged, so a change saved meanwhile in
  // another window is not refused because of it.
  if (input.id && input.action === 'draft' && unchanged(inst, input.id, input))
    return get(inst, input.id)
  return inst.db.transaction(() => {
    const was = input.id ? get(inst, input.id) : undefined
    let p = store(inst, input, actor.name)
    if (was) p = keepBefore(inst, actor, was, p)
    const later =
      input.first && input.action === 'queue'
        ? inLine(inst, p.channels, p.labels, p.scheduledAt!, p.id)
        : []
    if (later.length) p = putFirst(inst, p, later)
    auditPost(inst, actor, `post.${input.action}`, p)
    if (later.length)
      inst.audit.add(
        actor,
        'post.move',
        `Moved ${later.length === 1 ? 'the post' : `${later.length} posts`} after it in the queue to the next posting time`,
        p.id,
      )
    return p
  })
}

/**
 * Puts a post in the queue at each channel's own next posting time: one post for each of these
 * times. The first is the post itself. Answers with how many there are.
 */
export function saveApart(inst: Instance, actor: Actor, input: SaveInput) {
  if (input.id && someOut(inst, input.id))
    throw new UserError(
      'This post is out on some channels already, so it stays one post.',
      'CONFLICT',
    )
  const wrong = problems(inst, input)
  if (wrong.length) throw new UserError(wrong.join(' '))
  return inst.db.transaction(() => {
    // Sent again after its answer was lost: those it made that still wait are made afresh.
    if (input.key) {
      const made = inst.db
        .delete(posts)
        .where(and(like(posts.saveKey, `${input.key}#%`), eq(posts.status, 'scheduled')))
        .returning({ id: posts.id })
        .all()
      for (const p of made) inst.jobs.cancel(`post:${p.id}`)
    }
    const id = byKey(inst, input.key)?.id ?? input.id
    const own = ownSlots(inst, input.channels, input.labels ?? [], id)
    if (!own.length) return { posts: [save(inst, actor, { ...input, action: 'queue' })] }
    return {
      posts: own.map(({ channels: to }, i) =>
        save(inst, actor, {
          ...input,
          action: 'queue',
          channels: to,
          // Those that take none are on their own now.
          firstComment: to.some((c) => platform(channels.row(inst, c).platform).firstComment)
            ? input.firstComment
            : null,
          ...(i && { id: undefined, updatedAt: undefined, key: input.key && `${input.key}#${i}` }),
        }),
      ),
    }
  })
}

/** Puts a post at the time of the first of `line`, and each of those at the time of the next. */
function putFirst(inst: Instance, p: PostDTO, line: { id: string; at: Date }[]) {
  const times = [...line.map((x) => x.at), p.scheduledAt!]
  for (const [i, { id }] of [p, ...line].entries()) {
    inst.db
      .update(posts)
      .set({
        scheduledAt: times[i],
        // Its own save can still be sent again.
        ...(i && { saveKey: changedKey(must(inst, id).saveKey) }),
        updatedAt: inst.now(),
      })
      .where(eq(posts.id, id))
      .run()
    queuePublish(inst, id, times[i])
  }
  return get(inst, p.id)
}

/**
 * A post the app writes itself, named after what it is `from`. One not ready to go out is a draft
 * whose note says why;
 * with `fit`, one too long for a channel is a thread there, and files it has no room for are left out.
 */
export function saveFrom(
  inst: Instance,
  from: string,
  become: 'draft' | 'queue' | 'now',
  input: Pick<
    SaveInput,
    | 'channels'
    | 'text'
    | 'overrides'
    | 'original'
    | 'summary'
    | 'asArticle'
    | 'thread'
    | 'media'
    | 'note'
    | 'warning'
    | 'poll'
    | 'labels'
    | 'firstComment'
    | 'scheduledAt'
  > & {
    /** With `now`: a little later. */
    at?: Date
  },
  fit = false,
) {
  const put = (what: typeof become, own?: Partial<SaveInput>) => {
    const action = what === 'now' ? 'schedule' : what
    // Scheduled for now, not published now: a paused queue holds it.
    const at = what === 'now' ? { scheduledAt: input.at ?? inst.now() } : {}
    const p = store(inst, { ...input, ...own, ...at, action }, from)
    auditPost(inst, null, `post.${action}`, p)
    return p
  }
  try {
    return put(become, fit && become !== 'draft' ? toFit(inst, input) : undefined)
  } catch (e) {
    if (become === 'draft' || !(e instanceof UserError)) throw e
    const why = `It did not go out by itself. ${e.message}`
    return put('draft', { note: cut([input.note, why].filter(Boolean).join('\n'), 1000) })
  }
}

/** A send with no answer that is still being looked for: not one left to the person to settle. */
const toSettle = (tg: TargetRow) => tg.sending !== null && tg.status !== 'failed'

/**
 * The parts of a thread already out on a channel cannot change: the rest is matched to them by
 * position. Nor can one that may be out: it is looked for by its words, and new ones would go out
 * beside it.
 */
function keepLiveParts(inst: Instance, post: PostRow, input: SaveInput) {
  const sent = inst.db.select().from(postTargets).where(eq(postTargets.postId, post.id)).all()
  const liveFiles = mediaOf(inst, [post.id])
  for (const tg of sent) {
    const unsure = toSettle(tg)
    const n = (tg.remoteParts?.length ?? 0) + (unsure ? 1 : 0)
    // Zernio takes a whole thread at once: while one part may be out, none changes.
    const upTo = unsure ? Infinity : n
    const ch = channels.find(inst, tg.channelId)
    if (!ch) continue
    const p = platformFor(ch.platform, post)
    // One text only (Telegram): the adapter itself splits it. With its files out, the words may still
    // be to come, and can change; the second part says that they are out.
    const whole = !p.threads && !p.firstComment
    const oneText = whole && n === 1 && !p.fileByFile
    const on = channels.nameOf(inst, ch.id)
    const refuse = (why: string) =>
      new UserError(
        unsure
          ? `This post may already be on ${on}. ${BRAND.name} is still checking: try again in a few minutes.`
          : why,
        'CONFLICT',
      )
    // What is out for everyone would seem to be for a few, or the other way round.
    if (
      (n || tg.status === 'published') &&
      p.visibility &&
      input.visibility !== undefined &&
      input.visibility !== post.visibility
    )
      throw refuse(`This post is on ${on} already: who can see it stays as sent.`)
    if (!n || tg.status === 'published' || !input.channels.includes(tg.channelId)) continue
    // Its options too: Zernio is asked for the post as it was sent.
    const later = [
      'repeat',
      'repeatUntil',
      'repeatTexts',
      'repost',
      'pin',
      'removeAfter',
      'likedComment',
      'wordAnswer',
      'labels',
      'note',
      'storyToo',
      'storyAfter',
    ]
    const sentWith = OPTIONS.filter((k) => !later.includes(k))
    if (
      unsure &&
      sentWith.some(
        (k) => input[k] !== undefined && JSON.stringify(input[k]) !== JSON.stringify(post[k]),
      )
    )
      throw refuse('')
    if (
      platform(ch.platform).asArticle &&
      input.asArticle !== undefined &&
      input.asArticle !== post.asArticle
    )
      throw refuse(
        `This post is on ${on} already: it stays ${post.asArticle ? 'an article' : 'a post'}.`,
      )
    for (const list of LISTS)
      if (p[list] && input[list] !== undefined && input[list] !== post[list])
        throw refuse(`This post is on ${on} already: change its ${list} there.`)
    if (p.button && input.button !== undefined && input.button !== post.button)
      throw refuse(`This post is on ${on} already: its button stays as it is.`)
    if (
      p.event &&
      input.event !== undefined &&
      JSON.stringify(input.event) !== JSON.stringify(post.event)
    )
      throw refuse(`This post is on ${on} already: its event stays as it is.`)
    // The photos and videos of what is out: changed, the post would show what is not there.
    // Telegram can still send the text alone.
    const now = onChannel(
      tg.channelId,
      { ...input, noThread: input.noThread ?? post.noThread },
      input.media ?? [],
    )
    const was = onChannel(tg.channelId, post, liveFiles)
    const out = (all: { id: string; part: number }[]) =>
      all.flatMap((m) =>
        filesPerPart(p.threads) ? (m.part < upTo ? `${m.id} ${m.part}` : []) : m.id,
      )
    const files = out(now.files)
    const were = out(was.files)
    // Each photo of a story went out on its own: those still to come may change.
    const apart = post.story || p.fileByFile
    if (apart && files.slice(0, n).join() !== were.slice(0, n).join())
      throw refuse(
        `${n === 1 ? 'The first photo or video is' : `The first ${n} photos and videos are`} already live on ${on}: leave ${n === 1 ? 'it' : 'them'} in place.`,
      )
    if (post.story) continue
    if (!apart && files.join() !== were.join() && !(oneText && !files.length))
      throw refuse(
        `The photos and videos of this post are already live on ${on}: leave them as they are.`,
      )
    if (oneText) continue
    const parts = (text: string, thread: string[], comment: string | null | undefined) => {
      const out = textFor(p.threads, text, thread)
      if (p.firstComment && comment?.trim()) out.push(comment)
      return JSON.stringify(out.slice(0, upTo))
    }
    const before = parts(tg.textOverride ?? post.text, was.thread, post.firstComment)
    const after = parts(
      input.overrides?.[tg.channelId] ?? input.text,
      now.thread,
      input.firstComment,
    )
    if (before !== after)
      throw refuse(
        whole
          ? `The words of this post are already live on ${on}: leave them as they are.`
          : n === 1
            ? `The first part of this post is already live on ${on}: leave it as it is.`
            : `The first ${n} parts of this post are already live on ${on}: leave them as they are.`,
      )
  }
}

export function store(inst: Instance, raw: SaveInput, createdBy: string): PostDTO {
  const t = inst.now()
  const existing = raw.id ? must(inst, raw.id) : undefined
  const input = { ...once(raw), story: raw.story ?? existing?.story ?? false }
  if (existing?.status === 'publishing') throw busy()
  if (existing?.status === 'published')
    throw new UserError('This post is already published and cannot be changed.', 'CONFLICT')
  if (existing?.status === 'deleting') throw deleting()
  // Someone (an AI agent, another tab) saved it meanwhile: never write over their change unseen.
  if (existing && input.updatedAt && +existing.updatedAt !== +input.updatedAt) throw changedSince()
  if (existing) keepLiveParts(inst, existing, input)
  if (existing && existing.story !== input.story && someOut(inst, existing.id))
    throw new UserError(
      `This post is out on some channels already, so it stays ${existing.story ? 'a story' : 'a normal post'}.`,
      'CONFLICT',
    )
  // Votes already cast are for the answers as they were.
  if (
    existing &&
    input.poll !== undefined &&
    JSON.stringify(input.poll) !== JSON.stringify(existing.poll) &&
    someOut(inst, existing.id)
  )
    throw new UserError(
      'This post is out on some channels already, so its poll stays as it is.',
      'CONFLICT',
    )
  if (input.action === 'draft' && existing && someOut(inst, existing.id))
    throw new UserError(
      'This post is out on some channels already, so it cannot be a draft again. Schedule it instead.',
      'CONFLICT',
    )
  // A channel the post is already out on may since be removed or turned off: that part is done.
  const done = outOn(inst, existing?.id)
  const due = input.channels.filter((c) => !done.has(c))
  for (const id of due)
    if (!channels.exists(inst, id))
      throw new UserError(
        `There is no channel “${id}”: it was removed, or its id is wrong.`,
        'NOT_FOUND',
      )
  if (mediaRows(inst, input.media ?? []).length !== (input.media?.length ?? 0))
    throw new UserError(NOT_IN_LIBRARY)

  if (input.scheduledAt && Number.isNaN(+input.scheduledAt))
    throw new UserError('Pick a real date and time.')
  let status: PostStatus = 'draft'
  // Left out: as it was. Null: cleared.
  let at: Date | null =
    input.scheduledAt === undefined ? (existing?.scheduledAt ?? null) : input.scheduledAt
  // Published now, a post that repeats goes out again at its usual time.
  const sameTime = input.action !== 'queue' && +(at ?? 0) === +(existing?.scheduledAt ?? 0)
  const repeatFrom = (sameTime && existing?.repeatFrom) || (input.action === 'now' ? at : null)
  if (input.action !== 'draft') {
    const errs = problems(inst, input)
    if (errs.length) throw new UserError(errs.join(' '))
    status = 'scheduled'
    if (input.action === 'now') at = t
    else if (input.action === 'queue') {
      at = nextSlot(inst, due, input.labels ?? existing?.labels ?? [], t, input.id)
      // Its day is known only now, and an event may be over by then.
      const event = input.event === undefined ? existing?.event : input.event
      const late = event && problems(inst, { ...input, action: 'schedule', scheduledAt: at })
      if (late?.length) throw new UserError(late.join(' '))
    } else {
      if (!at) throw new UserError('Pick a date and time.')
      // A scheduled post held past its time (a paused queue, a rate limit) keeps it when edited.
      // The composer shows minutes only, so the same minute counts.
      const old = existing?.status === 'scheduled' ? existing.scheduledAt : null
      if (old && minute(at) === minute(old)) at = old
      else if (inPast(inst, at))
        throw new UserError('That time is in the past. Pick a later time or use Publish now.')
    }
  }

  const id = existing?.id ?? newId()
  const fields = {
    // Drizzle leaves alone what is undefined.
    ...Object.fromEntries(OPTIONS.map((k) => [k, input[k]])),
    // Another post, a copy, has not failed yet.
    likedComment: input.likedComment && {
      text: input.likedComment.text,
      likes: input.likedComment.likes,
    },
    ...(input.repeat === null && { repeatUntil: null, repeatTexts: null }),
    labels: input.labels && labels.spelled(inst, input.labels),
    status,
    text: input.text,
    thread: input.thread ?? [],
    firstComment: input.firstComment?.trim() ? input.firstComment : null,
    story: input.story,
    repeatFrom,
    scheduledAt: at,
    // An edit without a key (an agent's) marks the key: the composer's save sent again after a lost
    // answer then finds the post changed, rather than make it again or write over it.
    saveKey: input.key ?? changedKey(existing?.saveKey ?? null),
    updatedAt: t,
  }
  inst.db.transaction((tx) => {
    if (existing)
      tx.update(posts)
        .set({ ...fields, failReason: null })
        .where(eq(posts.id, id))
        .run()
    else
      tx.insert(posts)
        .values({ ...fields, id, createdBy, createdAt: t })
        .run()
    // Channels that already have this post (or part of it) keep their row: an edit never resends it there.
    const picked = (ch: string) => input.channels.includes(ch)
    const rows = tx
      .select()
      .from(postTargets)
      .where(eq(postTargets.postId, id))
      .all()
      .filter(
        (r) =>
          r.status === 'published' ||
          !!r.remoteParts?.length ||
          // A send still to be settled, or a wait for a rate limit, stays only on a channel the
          // post still goes to.
          (picked(r.channelId) && (r.sending != null || (!!r.retryAt && r.retryAt > t))),
      )
    const live = rows.map((r) => r.channelId)
    // A channel the post is out on keeps the text it went out with, as its own version.
    if (existing && existing.text !== input.text)
      for (const r of rows)
        if (r.status === 'published' && r.textOverride === null)
          tx.update(postTargets)
            .set({ textOverride: existing.text, asSent: true })
            .where(and(eq(postTargets.postId, id), eq(postTargets.channelId, r.channelId)))
            .run()
    tx.delete(postTargets)
      .where(and(eq(postTargets.postId, id), notInArray(postTargets.channelId, live)))
      .run()
    const ownOf = (ch: string) => input.overrides?.[ch] ?? null
    // A composer may still hold it after nothing went out: the text with the link of a post it quotes.
    const filled = (ch: string, own: string | null) =>
      !!existing &&
      own !== existing.text &&
      own === quoting(inst, ch, existing.text, new Date(0)).text
    // What went out there comes back with the post as if written for it: it follows the text again,
    // unless part of the post is out, or may be: it is looked for by those words.
    const wordsFor = (r: (typeof rows)[number], own: string | null) => {
      const same = (r.asSent && own === r.textOverride) || filled(r.channelId, own)
      const out = !!r.remoteParts?.length || toSettle(r)
      return { textOverride: same && !out ? null : own, asSent: same && out }
    }
    const kept = (ch: string) => and(eq(postTargets.postId, id), eq(postTargets.channelId, ch))
    for (const r of rows.filter((r) => r.status !== 'published'))
      if (picked(r.channelId))
        // Kept and not out yet: it takes the new version. An edit is the person's go-ahead too, so
        // one that failed is tried again, also when its last answer was lost.
        tx.update(postTargets)
          .set({
            ...wordsFor(r, ownOf(r.channelId)),
            ...(r.status === 'failed' && { status: 'pending', error: null, sending: null }),
          })
          .where(kept(r.channelId))
          .run()
      // Taken off the post with part of it out: what is out stays, nothing more goes there.
      else
        tx.update(postTargets)
          .set({ status: 'published', sending: null, error: null, publishedAt: t })
          .where(kept(r.channelId))
          .run()
    const fresh = input.channels.filter((ch) => !live.includes(ch))
    if (fresh.length)
      tx.insert(postTargets)
        .values(
          fresh.map((ch) => ({
            postId: id,
            channelId: ch,
            textOverride: filled(ch, ownOf(ch)) ? null : ownOf(ch),
          })),
        )
        .run()
    tx.delete(postMedia).where(eq(postMedia.postId, id)).run()
    const m = input.media ?? []
    // Alt text the same as the file's own is not the post's: it follows the file's when changed.
    const own = new Map(mediaRows(inst, m).map((r) => [r.id, r.alt]))
    if (m.length)
      tx.insert(postMedia)
        .values(
          m.map((x, i) => ({
            postId: id,
            mediaId: x.id,
            position: i,
            part: x.part ?? 0,
            skip: x.skip ?? [],
            alt: x.alt == null || x.alt === own.get(x.id) ? null : x.alt,
          })),
        )
        .run()
    // A kept time that has passed goes as soon as it can (never counted as missed).
    // While the queue is paused it is due at once: there is time enough to change it.
    if (input.action === 'now')
      queuePublish(inst, id, shift(t, queuePaused(inst) ? 0 : (input.undoMs ?? 0)), true)
    else if (status === 'scheduled') queuePublish(inst, id, at! < t ? t : at!)
    else inst.jobs.cancel(`post:${id}`)
  })
  return get(inst, id)
}

/**
 * Tries to publish (or take down) a post this many times before it shows as failed: over about an
 * hour, so it outlives an outage of its platform or of the server's own internet.
 */
export const ATTEMPTS = 8

/**
 * Queues the publish job for a post, replacing any queued one. In the same transaction as the
 * post's own change: on a full disk or in a power cut it would else say Scheduled and never go out.
 * `atOnce`: not from the queue.
 */
export const queuePublish = (inst: Instance, id: string, at: Date, atOnce = false) =>
  inst.jobs.enqueue(
    'post.publish',
    { postId: id, atOnce },
    { runAt: at, dedupeKey: `post:${id}`, maxAttempts: ATTEMPTS },
  )

/**
 * Deletes a post for `actor` and logs it. Draft access keeps to drafts. A post out somewhere is
 * taken down there first, in the background; it is deleted here once that is done. Asked again
 * while it is taken down, it tries the channels that failed again, or with `byHand`, takes the
 * person's word that they took it down there themselves.
 */
export function remove(inst: Instance, actor: Actor, id: string, byHand = false) {
  const p = changeable(inst, actor.scope, id, 'delete')
  if (p.status === 'publishing') throw busy()
  if (p.status === 'deleting') return { ok: true, deleted: takedown.again(inst, actor, p, byHand) }
  return { ok: true, deleted: takeAway(inst, actor, p) }
}

/** Deletes a post, or starts to take it down where it is out. `actor` null: by itself. */
export function takeAway(inst: Instance, actor: Actor | null, p: PostDTO) {
  const { id } = p
  const targets = inst.db.select().from(postTargets).where(eq(postTargets.postId, id)).all()
  const live = targets.filter(takedown.isLive).map((t) => t.channelId)
  if (!live.length) {
    inst.db.transaction((tx) => {
      tx.delete(posts).where(eq(posts.id, id)).run() // its targets, media links and stats go with it
      inst.jobs.cancel(`post:${id}`)
    })
    auditPost(inst, actor, 'post.delete', p)
    return true
  }
  inst.db.transaction((tx) => {
    tx.update(posts)
      .set({ status: 'deleting', failReason: null, updatedAt: inst.now() })
      .where(eq(posts.id, id))
      .run()
    for (const t of targets)
      tx.update(postTargets)
        .set({
          takedown: live.includes(t.channelId) ? 'pending' : 'done',
          error: null,
          retryAt: null,
        })
        .where(and(eq(postTargets.postId, id), eq(postTargets.channelId, t.channelId)))
        .run()
    inst.jobs.cancel(`post:${id}`)
    takedown.queue(inst, id)
  })
  auditPost(inst, actor, 'post.takedown', p)
  return false
}

/**
 * Moves a post to another time for `actor` (drag and drop on the calendar) and logs it. A failed
 * post moved later is tried again then.
 */
export function move(inst: Instance, actor: Actor, id: string, at: Date) {
  const before = +(must(inst, id).scheduledAt ?? 0)
  const moved = putAt(inst, actor, id, at)
  if (before !== +at) auditPost(inst, actor, 'post.move', moved)
  return moved
}

/** `move`, for one of many posts: what is done to them all is one line in the activity log. */
export function putAt(inst: Instance, actor: Actor, id: string, at: Date) {
  const p = changeable(inst, actor.scope, id, 'move')
  if (p.status === 'publishing') throw busy()
  if (isOut(p.status)) throw new UserError('Published posts stay where they are.', 'CONFLICT')
  if (p.scheduledAt && +p.scheduledAt === +at) return p
  if (p.status !== 'draft' && inPast(inst, at)) throw new UserError('That time is in the past.')
  if (p.status === 'failed') reschedule(inst, id, at, false)
  else
    inst.db.transaction((tx) => {
      // A new time is a fresh go-ahead, as an edit is: a channel that failed is tried again, and
      // an old "Trying again at …" no longer applies. Not one that may be out already ("Not sure
      // X got the post"): only Retry sends that again.
      tx.update(posts)
        .set({
          scheduledAt: at,
          repeatFrom: null,
          failReason: null,
          saveKey: changedKey(must(inst, id).saveKey),
          updatedAt: inst.now(),
        })
        .where(eq(posts.id, id))
        .run()
      tx.update(postTargets)
        .set({ status: 'pending', error: null, sending: null })
        .where(
          and(
            eq(postTargets.postId, id),
            eq(postTargets.status, 'failed'),
            isNull(postTargets.sending),
          ),
        )
        .run()
      if (p.status === 'scheduled') queuePublish(inst, id, at)
    })
  return get(inst, id)
}

/** Two scheduled posts take each other's time. Answers with the first. */
export const swap = (inst: Instance, actor: Actor, id: string, other: string) =>
  inst.db.transaction(() => {
    const [a, b] = [id, other].map((x) => must(inst, x))
    if (a.status !== 'scheduled' || b.status !== 'scheduled')
      throw new UserError('Only scheduled posts can trade times.', 'CONFLICT')
    move(inst, actor, b.id, a.scheduledAt!)
    return move(inst, actor, a.id, b.scheduledAt!)
  })

/**
 * Tries a failed post again, for `actor`, and logs it: now, or `later`, at its next free posting time.
 * What may be out already is looked for first: found, it is not sent twice.
 */
export async function retry(
  inst: Instance,
  actor: Actor,
  id: string,
  {
    unsure = true,
    later = false,
    stopped,
  }: { unsure?: boolean; later?: boolean; stopped?: () => string | undefined } = {},
) {
  const failed = () => {
    if (must(inst, id).status !== 'failed')
      throw new UserError('Only failed posts can be retried.', 'CONFLICT')
  }
  failed()
  await findLost(inst, id)
  failed()
  const why = stopped?.()
  if (why) throw new UserError(why)
  const maybeOut = and(eq(postTargets.postId, id), isNotNull(postTargets.sending))
  if (!unsure && inst.db.select().from(postTargets).where(maybeOut).get())
    throw new UserError('A post that may be out already is left: open it to check.')
  if (later) {
    const { channels: on, labels } = get(inst, id)
    return move(inst, actor, id, nextSlot(inst, on, labels, inst.now(), id))
  }
  reschedule(inst, id, inst.now())
  const p = get(inst, id)
  auditPost(inst, actor, 'post.retry', p)
  return p
}

/**
 * Marks as out what a platform has after all, though its answer never came. Before a post is changed,
 * moved or tried again: else its new words would go out beside the old ones. `waits`: nobody is
 * waiting, so a slow platform gets its time.
 */
export async function findLost(inst: Instance, id: string, waits = false) {
  const post = row(inst, id)
  // One going out right now looks by itself.
  if (!post || post.status === 'publishing') return
  const targets = inst.db.select().from(postTargets).where(eq(postTargets.postId, id)).all()
  const looks = Promise.all(
    targets.map(async (tg) => {
      const r = channels.find(inst, tg.channelId)
      if (!r?.enabled || tg.status === 'published') return
      while (tg.sending != null) {
        const found = await lost
          .find(inst, channels.ctxOf(inst, r), post, tg)
          .catch(() => undefined)
        if (found === undefined) return
        const now = found ? lost.foundAs(inst, post, tg, found, r.accountId) : { sending: null }
        inst.db
          .update(postTargets)
          .set(now)
          .where(
            and(
              eq(postTargets.postId, id),
              eq(postTargets.channelId, tg.channelId),
              eq(postTargets.status, tg.status),
              eq(postTargets.sending, tg.sending),
            ),
          )
          .run()
        Object.assign(tg, now)
      }
    }),
  )
  // A platform that is slow to answer holds up nobody.
  await (waits ? looks : Promise.race([looks, Bun.sleep(10_000)]))
}

/**
 * Schedules a failed post again at `at`: what did not go out is sent then. `unsure`: also what
 * may be out already (Retry is the person's go-ahead for that; a move is not).
 */
function reschedule(inst: Instance, id: string, at: Date, unsure = true) {
  // A channel turned off would only fail again: said now, as Publish now does.
  const due = inst.db
    .select({ id: postTargets.channelId })
    .from(postTargets)
    .where(and(eq(postTargets.postId, id), ne(postTargets.status, 'published')))
    .all()
    .map((t) => t.id)
  const off = due.filter((c) => !channels.row(inst, c).enabled)
  if (off.length)
    throw new UserError(
      channels
        .namesOf(inst, off)
        .map((n) => `${n} is turned off.`)
        .join(' '),
    )
  inst.db.transaction((tx) => {
    tx.update(postTargets)
      .set({ status: 'pending', error: null, sending: null })
      .where(
        and(
          eq(postTargets.postId, id),
          ne(postTargets.status, 'published'),
          unsure ? undefined : isNull(postTargets.sending),
        ),
      )
      .run()
    tx.update(posts)
      .set({
        status: 'scheduled',
        failReason: null,
        scheduledAt: at,
        // Tried again now, it still repeats at its usual time.
        repeatFrom: unsure ? sql`coalesce(${posts.repeatFrom}, ${posts.scheduledAt})` : null,
        updatedAt: inst.now(),
      })
      .where(eq(posts.id, id))
      .run()
    queuePublish(inst, id, at, unsure)
  })
}

/**
 * The link card a post with this link may get, for the composer's preview, its picture inline
 * (the browser cannot be sent to any address a post names). `missing`: there is no such page.
 */
export async function linkCard(inst: Instance, url: string): Promise<LinkCard | 'missing' | null> {
  const got = await loadCard((u, max, cut) => fetchPublic(inst, u, max, cut), url).catch((e) =>
    e?.noPage ? ('missing' as const) : null,
  )
  if (!got || got === 'missing') return got
  const { card, pic } = got
  return {
    ...card,
    image: pic
      ? `data:${pic.type.split(';')[0]};base64,${Buffer.from(await pic.bytes()).toString('base64')}`
      : null,
  }
}
