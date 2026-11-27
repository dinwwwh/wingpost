import { and, asc, desc, eq, or, sql } from 'drizzle-orm'

import { newId } from '../../core/auth/tokens'
import { UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { platform } from '../platforms'
import { inbox, posts, postTargets } from '../schema'
import { rest, resting } from './background'
import * as channels from './channels'
import { general } from './settings'

type Row = typeof inbox.$inferSelect
const byThread = (key: string) => eq(inbox.threadKey, key)

/**
 * Pulls new replies from every connected channel that supports it. The background check passes
 * `due` so each channel is only asked as often as its setting says; "Check now" asks them all.
 * A channel whose checks are off is never asked.
 */
export async function sync(inst: Instance, opts: { due?: boolean } = {}): Promise<number> {
  let added = 0
  for (const ch of channels.usable(inst)) {
    const p = platform(ch.id)
    if (!p.fetchReplies || ch.status === 'expired' || !channels.featureOn(inst, ch.id, 'inbox'))
      continue
    if (resting(inst, ch.id)) continue
    const every = channels.inboxEvery(inst, ch.id)
    if (!every) continue
    // A minute of slack so a 5-minute setting is not skipped by a tick that comes a little early.
    const now = inst.now().getTime()
    if (opts.due && now - inst.settings.get(`inbox:last:${ch.id}`, 0) < every * 60_000 - 60_000)
      continue
    inst.settings.set(`inbox:last:${ch.id}`, now)
    const since = new Date(inst.settings.get(`inbox:since:${ch.id}`, now - 7 * 86400_000))
    try {
      const items = await p.fetchReplies(channels.ctxFor(inst, ch.id), since)
      for (const it of items) {
        // The post this reply is on: its first part, or any part of a thread.
        const post = it.postRemoteId
          ? inst.db
              .select({
                postId: postTargets.postId,
                text: sql<string>`COALESCE(${postTargets.textOverride}, ${posts.text})`,
              })
              .from(postTargets)
              .innerJoin(posts, eq(posts.id, postTargets.postId))
              .where(
                and(
                  eq(postTargets.channelId, ch.id),
                  or(
                    eq(postTargets.remoteId, it.postRemoteId),
                    sql`EXISTS (SELECT 1 FROM json_each(${postTargets.remoteParts}) WHERE value = ${it.postRemoteId})`,
                  ),
                ),
              )
              .get()
          : undefined
        const r = inst.db
          .insert(inbox)
          .values({
            id: newId(),
            channelId: ch.id,
            remoteId: it.remoteId,
            threadKey: it.threadKey,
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
          inst.db.update(inbox).set({ done: false }).where(byThread(it.threadKey)).run()
        }
      }
      inst.settings.set(`inbox:since:${ch.id}`, now - 10 * 60_000)
    } catch (e) {
      rest(inst, ch.id, e)
      inst.log.warn(`inbox sync ${ch.id}`, e instanceof Error ? e.message : e)
    }
  }
  return added
}

export function threads(
  inst: Instance,
  opts: { filter?: 'all' | 'unread' | 'done'; channel?: string } = {},
) {
  const rows = inst.db.select().from(inbox).orderBy(asc(inbox.createdAt)).all()
  const map = new Map<string, Row[]>()
  for (const r of rows) map.set(r.threadKey, [...(map.get(r.threadKey) ?? []), r])
  const out = [...map.entries()]
    .map(([key, msgs]) => {
      const theirs = msgs.filter((m) => !m.mine)
      const last = msgs[msgs.length - 1]
      const first = theirs[0] ?? msgs[0]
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
    })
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
  const first = msgs.find((m) => !m.mine) ?? msgs[0]
  return {
    key,
    channelId: first.channelId,
    author: first.authorName,
    handle: first.authorHandle,
    postText: first.postText,
    done: msgs.every((m) => m.done),
    messages: msgs.map((m) => ({
      id: m.id,
      mine: m.mine,
      author: m.authorName,
      text: m.text,
      at: m.createdAt,
    })),
  }
}

export function markRead(inst: Instance, key: string) {
  inst.db.update(inbox).set({ read: true }).where(byThread(key)).run()
}
export function setDone(inst: Instance, key: string, done: boolean) {
  inst.db.update(inbox).set({ done, read: true }).where(byThread(key)).run()
}

export async function reply(inst: Instance, key: string, text: string) {
  if (!text.trim()) throw new UserError('Write a reply first.')
  const msgs = inst.db
    .select()
    .from(inbox)
    .where(and(byThread(key), eq(inbox.mine, false)))
    .orderBy(desc(inbox.createdAt))
    .all()
  const target = msgs[0]
  if (!target?.replyRef) throw new UserError('Conversation not found', 'NOT_FOUND')
  const p = platform(target.channelId)
  if (!p.reply) throw new UserError(`${p.name} replies are not supported yet.`)
  if (!channels.describe(inst, p.id).enabled)
    throw new UserError(`${p.name} is turned off. Turn it on in Settings › Channels to reply.`)
  if (!channels.featureOn(inst, p.id, 'inbox'))
    throw new UserError(
      `The inbox is off for ${p.name}, or ${p.name} did not grant it. Turn it on in Settings › Channels and reconnect.`,
    )
  if (p.count(text) > p.limit) throw new UserError(`The reply is too long for ${p.name}.`)
  const r = await p.reply(channels.ctxFor(inst, p.id), target.replyRef, text).catch((e) => {
    rest(inst, p.id, e)
    throw e
  })
  inst.db
    .insert(inbox)
    .values({
      id: newId(),
      channelId: p.id,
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
  return inst.db
    .select({ key: inbox.threadKey })
    .from(inbox)
    .groupBy(inbox.threadKey)
    .having(and(unread, open))
    .all().length
}
