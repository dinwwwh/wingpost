// Posts made outside Wingpost (by hand, or before it), brought in so Analytics counts them too.
import { and, eq, inArray, sql } from 'drizzle-orm'

import type { Actor } from '../../core/auth/provider'
import { newId } from '../../core/auth/tokens'
import { errMsg, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { openPublic } from '../../core/public-fetch'
import { shift } from '../../core/time'
import { oneLine } from '../../core/words'
import { platform } from '../platforms'
import { cut, MAX_UPLOAD } from '../platforms/count'
import type { FileThere, OnAccount } from '../platforms/types'
import { postMedia, posts, postTargets } from '../schema'
import { called, wordsOf } from './audit'
import * as channels from './channels'
import { upload } from './media'
import { get } from './post-list'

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
  const fresh = notHere(inst, channel, threadsOf(all))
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

/** The channels of the post from here that is at this address. */
export function channelsOf(inst: Instance, link: string) {
  const here = inst.db
    .select({ id: postTargets.postId })
    .from(postTargets)
    .where(eq(postTargets.remoteUrl, link))
  const all = inst.db.select({ id: postTargets.channelId }).from(postTargets)
  return all
    .where(inArray(postTargets.postId, here))
    .all()
    .map((t) => t.id)
}

/** Those of a channel's posts that did not go out from here, nor were brought in (unless `anew`). */
export function notHere(inst: Instance, channel: string, all: Thread[], anew = false) {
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
  // An album on Telegram is several messages, listed in one.
  const here = new Set(
    targets.flatMap((t) => [t.id, ...(t.parts ?? [])]).flatMap((x) => x?.split(',')),
  )
  // Sent, and its answer lost: what came out then may be that post.
  const unsure = targets.flatMap((t) => (t.sending != null && t.sentAt ? [+t.sentAt] : []))
  const mayBe = (at: number) => unsure.some((t) => at > t - 60_000 && at < t + TOGETHER_MS)
  return all.filter((x) => !here.has(x.id) && !mayBe(+x.at))
}

function add(inst: Instance, channelId: string, accountId: string | null, x: Thread) {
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
        thread: x.later.map((t) => t.text),
        poll: x.poll,
        outside: true,
        filesWere: [x, ...x.later].find((t) => t.files)?.files,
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
      remoteParts: [x, ...x.later].map((t) => t.id),
      remoteUrl: x.url,
      publishedAt: x.at,
    })
    .run()
}

/** Each post with the later posts of its thread, the first of them first. Answers to others are left out. */
export function threadsOf(all: OnAccount[]) {
  const byId = new Map(all.map((x) => [x.id, x]))
  const first = (x: OnAccount): OnAccount | undefined => {
    const before = x.after && byId.get(x.after)
    return before ? first(before) : x.after ? undefined : x
  }
  // Listed the newest first, also those of one second.
  const later = all.filter((x) => x.after).toReversed()
  const parts = Map.groupBy(
    later.toSorted((a, b) => +a.at - +b.at),
    first,
  )
  return all.filter((x) => !x.after).map((x) => ({ ...x, later: parts.get(x) ?? [] }))
}
type Thread = ReturnType<typeof threadsOf>[number]

/** Brings the files of a channel's post, or of each post of a thread, into the library. */
export async function copyFiles(
  inst: Instance,
  channel: string,
  of: Pick<OnAccount, 'id' | 'has'>[],
  name: string,
) {
  const media: { id: string; part: number }[] = []
  /** Not all could be copied. */
  let missing = false
  for (const [part, { id, has }] of of.entries()) {
    let there: FileThere[] = has ?? []
    try {
      const p = platform(channels.row(inst, channel).platform)
      if (!has) there = await p.filesOn!(channels.ctxFor(inst, channel), id)
    } catch (e) {
      inst.log.warn(`no files of ${id} on ${channel}`, errMsg(e))
      missing = true
    }
    for (const { url, alt, get } of there)
      try {
        if (!url && !get) throw new Error('Its address is not given out.')
        const file = get ? await get() : await openPublic(inst, url!, MAX_UPLOAD)
        const own = there.length + of.length > 2 ? `${name} ${media.length + 1}` : name
        media.push({ id: (await upload(inst, null, file, own, alt)).id, part })
      } catch (e) {
        inst.log.warn(`a file of ${id} on ${channel}`, errMsg(e))
        missing = true
      }
  }
  return { media, missing: missing || !media.length }
}

/** What a file of a post with these words is called: no links. */
export const nameFor = (words: string) => cut(oneLine(words.replace(/https?:\S+/g, '')), 60)

/** Gives a post that is out its photos or video back, from a channel it is on: for one like it. */
export async function bringFiles(inst: Instance, actor: Actor, id: string) {
  const post = get(inst, id)
  if (post.media.length) return { post, missing: false }
  let got: Awaited<ReturnType<typeof copyFiles>> | undefined
  const on = inst.db.select().from(postTargets).where(eq(postTargets.postId, id)).all()
  for (const t of on) {
    const c = channels.find(inst, t.channelId)
    if (!c || c.accountId !== t.accountId || t.status !== 'published' || !t.remoteId) continue
    const p = platform(c.platform)
    if (!p.filesOn) continue
    const name = nameFor(wordsOf(inst, post)) || channels.nameOf(inst, c.id)
    // A thread's posts each have their own.
    const parts = (p.threads === 'replies' && t.remoteParts) || [t.remoteId]
    got = await copyFiles(
      inst,
      c.id,
      parts.map((id) => ({ id })),
      name,
    )
    if (got.media.length) break
  }
  if (!got?.media.length)
    throw new UserError(
      'They could not be copied. Download them there, then add them to the new post.',
    )
  const { media, missing } = got
  inst.db.transaction((tx) => {
    // Pressed on two devices: once.
    if (get(inst, id).media.length) return
    tx.insert(postMedia)
      .values(media.map((m, position) => ({ mediaId: m.id, part: m.part, postId: id, position })))
      .run()
    inst.audit.add(
      actor,
      'post.files',
      `Copied the photos or video of ${called(inst, post)} here`,
      id,
    )
  })
  return { post: get(inst, id), missing }
}
