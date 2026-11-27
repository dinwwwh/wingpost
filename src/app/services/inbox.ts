import { and, asc, count, desc, eq, or, sql } from 'drizzle-orm'

import { newId } from '../../core/auth/tokens'
import { errMsg, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { inbox, posts, postTargets } from '../schema'
import { rest, resting } from './background'
import * as channels from './channels'
import { general } from './settings'

const byThread = (key: string) => eq(inbox.threadKey, key)
type Row = typeof inbox.$inferSelect

/** The post a reply is on: its first part, or any part of a thread. */
const postOf = (inst: Instance, channelId: string, remoteId: string) =>
  inst.db
    .select({
      postId: postTargets.postId,
      text: sql<string>`COALESCE(${postTargets.textOverride}, ${posts.text})`,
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
export async function sync(inst: Instance, opts: { due?: boolean } = {}): Promise<number> {
  let added = 0
  for (const ch of channels.usable(inst)) {
    const p = channels.platformOf(inst, ch.id)
    if (!p.fetchReplies || !channels.featureOn(inst, ch.id, 'inbox') || resting(inst, ch.id))
      continue
    const wait = channels.inboxWait(inst, ch.id)
    if (!wait) continue
    // A minute of slack so a 5-minute setting is not skipped by a tick that comes a little early.
    const now = inst.now().getTime()
    if (opts.due && now - inst.settings.get(`inbox:last:${ch.id}`, 0) < wait * 60_000 - 60_000)
      continue
    inst.settings.set(`inbox:last:${ch.id}`, now)
    const since = new Date(inst.settings.get(`inbox:since:${ch.id}`, now - 7 * 86400_000))
    try {
      const items = await p.fetchReplies(channels.ctxFor(inst, ch.id), since)
      const before = added
      // Many replies answer the same thing: look each one up once. An answer to a message
      // already here joins its conversation; else it belongs to our post, if it is one.
      const found = new Map<string, Parent>()
      const parent = (rid: string): Parent | undefined => {
        const hit = found.get(rid) ?? earlier(inst, ch.id, rid) ?? postOf(inst, ch.id, rid)
        if (hit) found.set(rid, hit) // a miss is asked again: what it answers may come in this batch
        return hit
      }
      // One write to disk for the whole batch.
      inst.db.transaction(() => {
        for (const it of items) {
          const post = it.postRemoteId ? parent(it.postRemoteId) : undefined
          const threadKey = post?.threadKey ?? it.threadKey
          const r = inst.db
            .insert(inbox)
            .values({
              id: newId(),
              channelId: ch.id,
              remoteId: it.remoteId,
              threadKey,
              postId: post?.postId ?? null,
              postText: post?.text ?? null,
              authorName: it.authorName,
              authorHandle: it.authorHandle ?? null,
              text: it.text,
              replyRef: it.replyRef,
              createdAt: it.createdAt,
            })
            .onConflictDoNothing()
            .returning({ id: inbox.id })
            .get()
          if (r) {
            added++
            inst.db.update(inbox).set({ done: false }).where(byThread(threadKey)).run()
          }
        }
      })
      inst.settings.set(`inbox:since:${ch.id}`, now - 10 * 60_000)
      // Checks in a row that found nothing new: see channels.inboxWait.
      const quiet = inst.settings.get(`inbox:quiet:${ch.id}`, 0)
      inst.settings.set(`inbox:quiet:${ch.id}`, added > before ? 0 : Math.min(quiet + 1, 10))
    } catch (e) {
      rest(inst, ch.id, e)
      inst.log.warn(`inbox sync ${ch.id}`, errMsg(e))
    }
  }
  return added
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
    snippet: last.text.slice(0, 140),
    at: last.createdAt,
    unread: theirs.some((m) => !m.read),
    done: msgs.every((m) => m.done),
    postText: first.postText,
  }
}
const messages = (msgs: Row[]) =>
  msgs.map((m) => ({ id: m.id, mine: m.mine, author: m.authorName, text: m.text, at: m.createdAt }))

/** Conversations, newest first, with counts for the filters. `withMessages` adds each one's messages. */
export function threads(
  inst: Instance,
  opts: { filter?: 'all' | 'unread' | 'done'; channel?: string; withMessages?: boolean } = {},
) {
  const rows = inst.db.select().from(inbox).orderBy(asc(inbox.createdAt)).all()
  const out = [...Map.groupBy(rows, (r) => r.threadKey)]
    .map(([key, msgs]) => ({
      ...summary(key, msgs),
      messages: opts.withMessages ? messages(msgs) : undefined,
    }))
    .toSorted((a, b) => b.at.getTime() - a.at.getTime())
  const counts = {
    all: out.filter((t) => !t.done).length,
    unread: out.filter((t) => t.unread && !t.done).length,
    done: out.filter((t) => t.done).length,
    byChannel: {} as Record<string, number>,
  }
  for (const t of out)
    if (!t.done) counts.byChannel[t.channelId] = (counts.byChannel[t.channelId] ?? 0) + 1
  const f = opts.filter ?? 'all'
  const list = out.filter(
    (t) =>
      (f === 'done' ? t.done : !t.done) &&
      (f !== 'unread' || t.unread) &&
      (!opts.channel || t.channelId === opts.channel),
  )
  return { threads: list, counts }
}

export function thread(inst: Instance, key: string) {
  const msgs = inst.db.select().from(inbox).where(byThread(key)).orderBy(asc(inbox.createdAt)).all()
  if (!msgs.length) throw new UserError('Conversation not found', 'NOT_FOUND')
  return { ...summary(key, msgs), messages: messages(msgs) }
}

export function markRead(inst: Instance, key: string) {
  inst.db.update(inbox).set({ read: true }).where(byThread(key)).run()
}
export function setDone(inst: Instance, key: string, done: boolean) {
  inst.db.update(inbox).set({ done, read: true }).where(byThread(key)).run()
}

export async function reply(inst: Instance, key: string, text: string) {
  if (!text.trim()) throw new UserError('Write a reply first.')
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
  if (!channels.row(inst, id).enabled)
    throw new UserError(`${name} is turned off. Turn it on in Settings › Channels to reply.`)
  if (!channels.featureOn(inst, id, 'inbox'))
    throw new UserError(
      `The inbox is off for ${name}, or ${name} did not grant it. Turn it on in Settings › Channels and reconnect.`,
    )
  if (p.count(text) > p.limit) throw new UserError(`The reply is too long for ${name}.`)
  const r = await p.reply(channels.ctxFor(inst, id), target.replyRef, text).catch((e) => {
    rest(inst, id, e)
    throw e
  })
  inst.db
    .insert(inbox)
    .values({
      id: newId(),
      channelId: id,
      remoteId: r.id,
      threadKey: key,
      postId: target.postId,
      postText: target.postText,
      authorName: general(inst).workspaceName,
      text,
      mine: true,
      createdAt: inst.now(),
      read: true,
      done: false,
    })
    .run()
  markRead(inst, key)
  return thread(inst, key)
}

/** Open conversations with an unread reply, for the badge. Counted in SQL: `state` asks on every refresh. */
export function unreadCount(inst: Instance): number {
  const unread = sql`SUM(CASE WHEN ${inbox.mine} = 0 AND ${inbox.read} = 0 THEN 1 ELSE 0 END) > 0`
  const open = sql`SUM(CASE WHEN ${inbox.done} = 0 THEN 1 ELSE 0 END) > 0`
  const threads = inst.db
    .select({ key: inbox.threadKey })
    .from(inbox)
    .groupBy(inbox.threadKey)
    .having(and(unread, open))
    .as('t')
  return inst.db.select({ n: count() }).from(threads).get()!.n
}
