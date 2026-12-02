import { and, asc, count, desc, eq, inArray, or, sql } from 'drizzle-orm'

import type { Actor } from '../../core/auth/provider'
import { newId } from '../../core/auth/tokens'
import { errMsg, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { platform } from '../platforms'
import { bytesFor, countFor, cut, withMention } from '../platforms/count'
import { channels as channelTable, inbox, posts, postTargets } from '../schema'
import { auditReply } from './audit'
import { rest, resting } from './background'
import * as channels from './channels'
import { channelText, tooLong } from './posts'
import { general } from './settings'

const byThread = (key: string) => eq(inbox.threadKey, key)
type Row = typeof inbox.$inferSelect

/** The post a reply is on: its first part, or any part of a thread. */
const postOf = (inst: Instance, channelId: string, remoteId: string) =>
  inst.db
    .select({
      postId: postTargets.postId,
      text: channelText,
    })
    .from(postTargets)
    .innerJoin(posts, eq(posts.id, postTargets.postId))
    .where(
      and(
        eq(postTargets.channelId, channelId),
        or(
          eq(postTargets.remoteId, remoteId),
          sql`EXISTS (SELECT 1 FROM json_each(${postTargets.remoteParts}) WHERE value = ${remoteId})`,
        ),
      ),
    )
    .get()

/** What a reply answers: our post, or (with its conversation) a message already here. */
type Parent = { threadKey?: string; postId: string | null; text: string | null }

const earlier = (inst: Instance, channelId: string, remoteId: string) =>
  inst.db
    .select({ threadKey: inbox.threadKey, postId: inbox.postId, text: inbox.postText })
    .from(inbox)
    .where(and(eq(inbox.channelId, channelId), eq(inbox.remoteId, remoteId)))
    .get()

/**
 * Pulls new replies from every connected channel that supports it. The background check passes
 * `due` so each channel is only asked as often as its setting says; "Check now" asks them all.
 * A channel whose checks are off is never asked.
 */
export async function sync(inst: Instance, opts: { due?: boolean } = {}) {
  let added = 0
  const failed: string[] = []
  for (const r of channels.all(inst)) {
    const id = r.id
    if (!platform(r.platform).fetchReplies) continue
    const wait = channels.inboxWait(inst, r)
    if (!wait) continue
    // A minute of slack so a 5-minute setting is not skipped by a tick that comes a little early.
    const now = inst.now().getTime()
    // A last check dated later than now (the clock was ahead) does not hold the next one back.
    const last = Math.min(inst.settings.get(`inbox:last:${id}`, 0), now)
    if (opts.due && now - last < wait * 60_000 - 60_000) continue
    if (channels.cannot(inst, id, 'inbox')) continue
    // Resting after the platform asked to slow down (a limit hit by another feature too): a check
    // asked for now says it could not, rather than "no new replies".
    if (resting(inst, id)) {
      if (!opts.due) failed.push(channels.nameOf(inst, id))
      continue
    }
    // A check of this channel already under way (Check now during a background check, or twice
    // at once) is waited for, not asked again: X charges for every read.
    let busy = checking.get(inst)
    if (!busy) checking.set(inst, (busy = new Map()))
    let run = busy.get(id)
    if (!run) {
      run = check(inst, r, now).finally(() => busy.delete(id))
      busy.set(id, run)
    }
    const n = await run
    if (n === null) failed.push(channels.nameOf(inst, id))
    else added += n
  }
  return { added, failed }
}

const checking = new WeakMap<Instance, Map<string, Promise<number | null>>>()

/**
 * Asks one channel for replies since its last check and stores the new ones; returns how many,
 * or null when the check failed (kept, to show in the Inbox, until one works).
 */
async function check(
  inst: Instance,
  r: typeof channelTable.$inferSelect,
  now: number,
): Promise<number | null> {
  const id = r.id
  const p = platform(r.platform)
  inst.settings.set(`inbox:last:${id}`, now)
  // From the last check, or the last week when there was none or it is dated later than now (the
  // clock was ahead): replies already here are not added twice.
  const kept = inst.settings.get(`inbox:since:${id}`, 0)
  const since = new Date(kept && kept <= now ? kept : now - 7 * 86400_000)
  const ctx = channels.ctxOf(inst, r)
  try {
    const items = await p.fetchReplies!(ctx, since)
    // Many replies answer the same thing: look each one up once. An answer to a message
    // already here joins its conversation; else it belongs to our post, if it is one.
    const found = new Map<string, Parent | null>()
    const parent = (rid: string) => {
      if (!found.has(rid)) found.set(rid, earlier(inst, id, rid) ?? postOf(inst, id, rid) ?? null)
      return found.get(rid)
    }
    const touched = new Set<string>()
    let n = 0
    // One write to disk for the whole batch, unless the channel was removed while this waited.
    const gone = inst.db.transaction(() => {
      if (!channels.exists(inst, id)) return true
      // Oldest first (platforms send newest first), so an answer finds what it answers.
      for (const it of items.toSorted((a, b) => +a.createdAt - +b.createdAt)) {
        const post = it.postRemoteId ? parent(it.postRemoteId) : null
        // Per channel: one message reaching two of your accounts is two conversations.
        const threadKey = post?.threadKey ?? `${id}:${it.threadKey}`
        const r = inst.db
          .insert(inbox)
          .values({
            id: newId(),
            channelId: id,
            remoteId: it.remoteId,
            threadKey,
            postId: post?.postId ?? null,
            postText: post?.text ?? null,
            authorName: it.authorName,
            authorHandle: it.authorHandle ?? null,
            // A photo or video alone still shows as something.
            text: it.text.trim() || '(No text, only media)',
            replyRef: it.replyRef,
            createdAt: it.createdAt,
          })
          .onConflictDoNothing()
          .returning({ id: inbox.id })
          .get()
        if (!r) continue
        n++
        touched.add(threadKey)
        // A reply to this one, later in the batch, joins its conversation.
        found.set(it.remoteId, {
          threadKey,
          postId: post?.postId ?? null,
          text: post?.text ?? null,
        })
      }
      // A new reply opens a finished conversation again.
      if (touched.size)
        inst.db
          .update(inbox)
          .set({ done: false })
          .where(inArray(inbox.threadKey, [...touched]))
          .run()
      return false
    })
    if (gone) return 0
    inst.settings.set(`inbox:since:${id}`, now - 10 * 60_000)
    inst.settings.delete(`inbox:error:${id}`)
    // Checks in a row that found nothing new: see channels.inboxWait.
    const quiet = inst.settings.get(`inbox:quiet:${id}`, 0)
    inst.settings.set(`inbox:quiet:${id}`, n ? 0 : Math.min(quiet + 1, 10))
    return n
  } catch (e) {
    rest(inst, ctx, e)
    inst.log.warn(`inbox sync ${id}`, errMsg(e))
    inst.settings.set(`inbox:error:${id}`, errMsg(e))
    return null
  }
}

/** A conversation as lists show it, from its messages in time order. */
function summary(key: string, msgs: Row[]) {
  const theirs = msgs.filter((m) => !m.mine)
  const first = theirs[0] ?? msgs[0]
  const last = msgs.at(-1)!
  return {
    key,
    channelId: first.channelId,
    author: first.authorName,
    handle: first.authorHandle,
    // Whole characters: an emoji is never cut in half.
    snippet: cut(last.text, 140),
    at: last.createdAt,
    unread: theirs.some((m) => !m.read),
    done: msgs.every((m) => m.done),
    postText: first.postText,
  }
}
const messages = (msgs: Row[]) =>
  msgs.map((m) => ({ id: m.id, mine: m.mine, author: m.authorName, text: m.text, at: m.createdAt }))

/**
 * Conversations, newest first, with counts for the filters. `withMessages` adds each listed one's
 * messages; `limit` keeps the newest few, and `more` says some were left out.
 */
export function threads(
  inst: Instance,
  opts: {
    filter?: 'all' | 'unread' | 'done'
    channel?: string
    withMessages?: boolean
    limit?: number
    offset?: number
  } = {},
) {
  // One row per conversation, worked out in SQL: the inbox only grows, and this runs every minute.
  const last = sql<number>`max(${inbox.createdAt})`
  const all = inst.db
    .select({
      key: inbox.threadKey,
      channelId: sql<string>`min(${inbox.channelId})`,
      unread: sql<boolean>`max(${inbox.mine} = 0 AND ${inbox.read} = 0) = 1`,
      done: sql<boolean>`min(${inbox.done}) = 1`,
    })
    .from(inbox)
    .groupBy(inbox.threadKey)
    .orderBy(desc(last))
    .all()
  const open = all.filter((t) => !t.done)
  const counts = {
    all: open.length,
    unread: open.filter((t) => t.unread).length,
    done: all.length - open.length,
    byChannel: {} as Record<string, number>,
  }
  for (const t of open) counts.byChannel[t.channelId] = (counts.byChannel[t.channelId] ?? 0) + 1
  const f = opts.filter ?? 'all'
  const shown = (f === 'done' ? all.filter((t) => t.done) : open).filter(
    (t) => (f !== 'unread' || t.unread) && (!opts.channel || t.channelId === opts.channel),
  )
  // Messages only for the conversations listed.
  const from = opts.offset ?? 0
  const page = shown
    .slice(from, opts.limit === undefined ? undefined : from + opts.limit)
    .map((t) => t.key)
  const rows = page.length
    ? inst.db
        .select()
        .from(inbox)
        .where(inArray(inbox.threadKey, page))
        .orderBy(asc(inbox.createdAt))
        .all()
    : []
  const byKey = Map.groupBy(rows, (r) => r.threadKey)
  const list = page.map((key) => ({
    ...summary(key, byKey.get(key)!),
    messages: opts.withMessages ? messages(byKey.get(key)!) : undefined,
  }))
  return { threads: list, counts, more: shown.length > from + list.length }
}

export function thread(inst: Instance, key: string) {
  const msgs = inst.db.select().from(inbox).where(byThread(key)).orderBy(asc(inbox.createdAt)).all()
  if (!msgs.length) throw new UserError('Conversation not found', 'NOT_FOUND')
  // Who a reply here names first, so the page counts the reply as sent.
  const to = msgs.findLast((m) => !m.mine && m.replyRef)
  const ch = channels.find(inst, msgs[0].channelId)
  const p = ch && platform(ch.platform)
  const mention = (to && p?.replyMention?.(to.replyRef!)) || null
  const warning = (to && p?.replyWarning?.(to.replyRef!)) || null
  return { ...summary(key, msgs), messages: messages(msgs), mention, warning }
}

export function markRead(inst: Instance, key: string) {
  inst.db.update(inbox).set({ read: true }).where(byThread(key)).run()
}
/**
 * Finishes a conversation, or opens it again. `seen` is the newest message on screen: one that came
 * in after it was not seen, so it stays unread and keeps the conversation open.
 */
export function setDone(inst: Instance, key: string, done: boolean, seen?: string) {
  const upTo =
    done && seen
      ? inst.db
          .select({ n: sql<number>`rowid` })
          .from(inbox)
          .where(and(byThread(key), eq(inbox.id, seen)))
          .get()?.n
      : undefined
  inst.db
    .update(inbox)
    .set({ done, read: true })
    .where(and(byThread(key), upTo === undefined ? undefined : sql`rowid <= ${upTo}`))
    .run()
}

/** Conversations with a reply on its way, per server. */
const replying = new WeakMap<Instance, Set<string>>()
/** The same reply sent again this soon is a retry (an agent that lost the answer): sent once. */
const SAME_REPLY_MS = 10 * 60_000

/** Sends a reply for `actor` and logs it. */
export async function reply(inst: Instance, actor: Actor, key: string, text: string) {
  if (!text.trim()) throw new UserError('Write a reply first.')
  // The last one stored: a message of theirs that came in after the reply ends the retry window,
  // even when it was written a little before.
  const last = inst.db
    .select()
    .from(inbox)
    .where(byThread(key))
    .orderBy(desc(sql`rowid`))
    .limit(1)
    .get()
  if (last?.mine && last.text === text && +inst.now() - +last.createdAt < SAME_REPLY_MS)
    return thread(inst, key)
  let busy = replying.get(inst)
  if (!busy) replying.set(inst, (busy = new Set()))
  if (busy.has(key))
    throw new UserError(
      'A reply to this conversation is on its way. Try again in a moment.',
      'CONFLICT',
    )
  busy.add(key)
  try {
    return await send(inst, actor, key, text)
  } finally {
    busy.delete(key)
  }
}

async function send(inst: Instance, actor: Actor, key: string, text: string) {
  const target = inst.db
    .select()
    .from(inbox)
    .where(and(byThread(key), eq(inbox.mine, false)))
    .orderBy(desc(inbox.createdAt))
    .limit(1)
    .get()
  if (!target?.replyRef) throw new UserError('Conversation not found', 'NOT_FOUND')
  const id = target.channelId
  const p = channels.platformOf(inst, id)
  const name = channels.nameOf(inst, id)
  if (!p.reply) throw new UserError(`${p.name} replies are not supported yet.`)
  const why = channels.cannot(inst, id, 'inbox')
  if (why) throw new UserError(why)
  const sent = withMention(p.replyMention?.(target.replyRef), text)
  const over =
    countFor(p.id, sent) +
    countFor(p.id, p.replyWarning?.(target.replyRef) ?? '') -
    channels.limitsOf(inst, channels.row(inst, id)).commentLimit
  if (over > 0) throw new UserError(`${tooLong('The reply', over)} for ${name}.`)
  const bytes = p.maxBytes ? bytesFor(p.id, sent) : 0
  if (p.maxBytes && bytes > p.maxBytes)
    throw new UserError(
      `The reply is ${bytes} bytes; ${name} takes at most ${p.maxBytes}. Use fewer emoji.`,
    )
  const ctx = channels.ctxFor(inst, id)
  const r = await channels.told(
    p.reply(ctx, target.replyRef, text).catch((e) => {
      rest(inst, ctx, e)
      // It may be out: sent again, it would be there twice.
      if (!channels.answered(e))
        throw new UserError(
          `Not sure ${name} got the reply: the answer never came. Check ${name} before you send it again.`,
        )
      throw e
    }),
  )
  // The account was removed while the reply went out: it is out, but there is nowhere to keep it.
  const ch = channels.find(inst, id)
  if (!ch) throw new UserError(`The reply went out, but ${name} was removed meanwhile.`, 'CONFLICT')
  inst.db
    .insert(inbox)
    .values({
      id: newId(),
      channelId: id,
      remoteId: r.id,
      threadKey: key,
      postId: target.postId,
      postText: target.postText,
      // Sent from the connected account, so it carries the account's name.
      authorName: ch.accountName ?? general(inst).workspaceName,
      text,
      mine: true,
      createdAt: inst.now(),
      read: true,
      // Answering a finished conversation keeps it finished.
      done: target.done,
    })
    .run()
  markRead(inst, key)
  const t = thread(inst, key)
  auditReply(inst, actor, key, t, text)
  return t
}

/** Open conversations with an unread reply, for the badge. Counted in SQL: `state` asks on every refresh. */
export function unreadCount(inst: Instance): number {
  // Only conversations with an unread reply are read (an index keeps them), not the whole inbox.
  const unread = inst.db
    .select({ key: inbox.threadKey })
    .from(inbox)
    .where(sql`${inbox.mine} = 0 AND ${inbox.read} = 0`)
  const threads = inst.db
    .select({ key: inbox.threadKey })
    .from(inbox)
    .where(inArray(inbox.threadKey, unread))
    .groupBy(inbox.threadKey)
    .having(sql`MIN(${inbox.done}) = 0`)
    .as('t')
  return inst.db.select({ n: count() }).from(threads).get()!.n
}
