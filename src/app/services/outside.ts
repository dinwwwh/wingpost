// Posts made outside Wingpost (by hand, or before it), brought in so Analytics counts them too.
import { and, eq, sql } from 'drizzle-orm'

import type { Actor } from '../../core/auth/provider'
import { newId } from '../../core/auth/tokens'
import { UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { shift } from '../../core/time'
import { platform } from '../platforms'
import type { OnAccount } from '../platforms/types'
import { posts, postTargets } from '../schema'
import * as channels from './channels'

/** The same words on another channel this soon before or after are one post. */
const TOGETHER_MS = 3600_000

/** Brings in what is on this channel's account and not here yet. Returns how many it added. */
export async function bringIn(inst: Instance, actor: Actor, channel: string) {
  const r = channels.row(inst, channel)
  const p = platform(r.platform)
  if (!p.posts) throw new UserError(`${p.name} does not let apps read your posts.`)
  const why = channels.cannot(inst, channel, 'analytics')
  if (why) throw new UserError(why)
  const mine = and(eq(postTargets.channelId, channel), eq(postTargets.accountId, r.accountId ?? ''))
  // Paid for once: later only what is newer than the newest one brought in.
  const newest = inst.db
    .select({ at: sql<number | null>`max(${postTargets.publishedAt})` })
    .from(postTargets)
    .innerJoin(posts, eq(posts.id, postTargets.postId))
    .where(and(mine, eq(posts.outside, true)))
    .get()?.at
  const ctx = channels.ctxFor(inst, channel)
  const all = await channels.told(ctx, p.posts(ctx, newest ? new Date(newest) : undefined))
  // Moved to another account while they were read.
  if (channels.find(inst, channel)?.accountId !== r.accountId) return { added: 0 }
  const fresh = notHere(inst, channel, all)
  inst.db.transaction(() => fresh.forEach((x) => add(inst, channel, r.accountId, x)))
  const added = fresh.length
  if (added)
    inst.audit.add(
      actor,
      'post.outside',
      `Added ${added === 1 ? 'a post' : `${added} posts`} made outside Wingpost from ${channels.nameOf(inst, channel)}`,
    )
  return { added }
}

/** Those of a channel's posts that did not go out from here, nor were brought in (unless `anew`). */
export function notHere(inst: Instance, channel: string, all: OnAccount[], anew = false) {
  const targets = inst.db
    .select({
      id: postTargets.remoteId,
      parts: postTargets.remoteParts,
      sending: postTargets.sending,
      sentAt: postTargets.sentAt,
    })
    .from(postTargets)
    .innerJoin(posts, eq(posts.id, postTargets.postId))
    .where(and(eq(postTargets.channelId, channel), anew ? eq(posts.outside, false) : undefined))
    .all()
  const here = new Set(targets.flatMap((t) => [t.id, ...(t.parts ?? [])]))
  // Sent, and its answer lost: what came out then may be that post.
  const unsure = targets.flatMap((t) => (t.sending != null && t.sentAt ? [+t.sentAt] : []))
  const mayBe = (at: number) => unsure.some((t) => at > t - 60_000 && at < t + TOGETHER_MS)
  return all.filter((x) => !here.has(x.id) && !mayBe(+x.at))
}

function add(inst: Instance, channelId: string, accountId: string | null, x: OnAccount) {
  const near = (ms: number) => +shift(x.at, ms)
  // Said on several channels at about the same time: one post.
  const same =
    x.text &&
    inst.db
      .select({ id: posts.id })
      .from(posts)
      .where(
        and(
          eq(posts.outside, true),
          eq(posts.text, x.text),
          sql`${posts.publishedAt} between ${near(-TOGETHER_MS)} and ${near(TOGETHER_MS)}`,
          sql`not exists (select 1 from ${postTargets} where ${postTargets.postId} = ${posts.id} and ${postTargets.channelId} = ${channelId})`,
        ),
      )
      .limit(1)
      .get()
  const postId = same ? same.id : newId()
  if (!same)
    inst.db
      .insert(posts)
      .values({
        id: postId,
        status: 'published',
        text: x.text,
        outside: true,
        filesWere: x.files,
        publishedAt: x.at,
        createdAt: x.at,
        updatedAt: x.at,
      })
      .run()
  inst.db
    .insert(postTargets)
    .values({
      postId,
      channelId,
      accountId,
      status: 'published',
      remoteId: x.id,
      remoteParts: [x.id],
      remoteUrl: x.url,
      publishedAt: x.at,
    })
    .run()
}
