import { and, eq, inArray, isNull, lte } from 'drizzle-orm'

import { sha256 } from '../../core/auth/tokens'
import type { Instance } from '../../core/instance'
import { shift } from '../../core/time'
import { type Platform, platform, type PlatformCtx } from '../platforms'
import { askFor, textFor } from '../platforms/count'
import type { MediaFile, PublishPart } from '../platforms/types'
import { posts, postTargets } from '../schema'
import * as channels from './channels'
import * as media from './media'
import { madeWithAi, shownAs } from './post-rules'
import { mediaOf } from './posts'

// An item sent whose answer never came (a timeout, a crash), or due before a restore, may be out. Here a platform is asked.

type Post = typeof posts.$inferSelect
type Target = typeof postTargets.$inferSelect

/**
 * The words of each item a channel gets, in order: the post, its thread, then the first comment.
 * A story has an item for each of its `files`, with no words: its text stays here, as a note.
 */
export function itemsOf(
  p: Platform,
  post: Post,
  tg: Pick<Target, 'textOverride'>,
  files: number,
): string[] {
  if (post.story) return Array.from({ length: files }, () => '')
  const texts = textFor(p.threads, tg.textOverride ?? post.text, post.thread)
  if (p.firstComment && post.firstComment?.trim()) texts.push(post.firstComment)
  return texts
}

export const mediaFiles = (inst: Instance, rows: ReturnType<typeof mediaOf>): MediaFile[] =>
  rows.map(({ postId: _, fileKey, ...m }) => ({
    ...m,
    file: inst.files.file(fileKey),
    publicUrl: (jpeg) => media.publicLink(inst, fileKey, jpeg),
    still: (side) => media.stillAsJpeg(inst, fileKey, side),
  }))

/** The post as a channel gets it: its items in order, the `files` with the first (a story: one each). */
export const partsOf = (
  p: Platform,
  post: Post,
  tg: Pick<Target, 'textOverride'>,
  files: MediaFile[],
  rows: ReturnType<typeof mediaOf>,
): PublishPart[] => {
  const ai = madeWithAi(post, rows)
  const carousel = !!p.carousel && shownAs(post, rows) === 'carousel'
  return itemsOf(p, post, tg, files.length).map((text, i) => ({
    text,
    media: post.story ? [files[i]] : i ? [] : files,
    story: post.story,
    ai: ai && (post.story || !i),
    carousel: carousel && !i,
    collaborators: i || post.story ? [] : post.collaborators,
    tags: i ? [] : post.tags,
    trial: post.trial && !i,
    warning: (p.warnings && post.warning) || undefined,
    poll:
      i || !post.poll
        ? undefined
        : { ...post.poll, ...askFor(p.threads, tg.textOverride ?? post.text, post.thread) },
  }))
}

/**
 * The same on every try of an item, and new once its words change: an item edited, or another
 * moved into its place (one taken off), is a new post, not the one sent before at that place.
 */
export const keyOf = (post: Post, channelId: string, i: number, text = '') => {
  const sent = post.poll && !i ? text + JSON.stringify(post.poll) : text
  return `${post.createdAt.getTime()}|${post.id}.${channelId}|${i}|${sha256(sent).slice(0, 12)}`
}

/**
 * Looks up the item this channel was sent last (`tg.sending`): its id there, null when it is safe
 * to send again, undefined when the platform cannot tell.
 */
export async function find(inst: Instance, ctx: PlatformCtx, post: Post, tg: Target) {
  const p = platform(channels.row(inst, tg.channelId).platform)
  const i = tg.sending!
  const rows = mediaOf(inst, [post.id])
  const parts = partsOf(p, post, tg, mediaFiles(inst, rows), rows)
  const text = parts[i]?.text ?? ''
  const found = await p.find?.(ctx, {
    i,
    key: keyOf(post, tg.channelId, i, text),
    text,
    files: !i && rows.length > 0,
    parts,
    story: post.story,
    // A minute before: the two clocks may differ.
    since: shift(post.scheduledAt ?? post.createdAt, -60_000),
    done: tg.remoteParts ?? [],
  })
  const sent = Math.max(+(post.scheduledAt ?? 0), +(post.lastTryAt ?? 0))
  // A list may miss a new post for some minutes, and reels altogether.
  const maybe = +inst.now() - sent < HOUR || (!i && rows.some((m) => m.kind === 'video'))
  return found === null && p.findLags && maybe ? undefined : found
}
const HOUR = 3600_000

/**
 * What to keep once it is found: the part is out, from the account the channel has now. Of a post
 * due before a restore, the next part may have followed it: that one is looked up then.
 */
export function foundAs(inst: Instance, post: Post, tg: Target, id: string): Partial<Target> {
  const remoteParts = [...(tg.remoteParts ?? [])]
  remoteParts[tg.sending!] = id
  const next = tg.sending! + 1
  return {
    sending: dueBeforeRestore(inst, post) && next < countOf(inst, post, tg) ? next : null,
    remoteParts,
    remoteId: remoteParts[0],
    ...(tg.sending === 0 && {
      publishedAt: inst.now(),
      accountId: channels.row(inst, tg.channelId).accountId,
    }),
  }
}

const countOf = (inst: Instance, post: Post, tg: Target) =>
  itemsOf(
    platform(channels.row(inst, tg.channelId).platform),
    post,
    tg,
    mediaOf(inst, [post.id]).length,
  ).length

export const dueBeforeRestore = (inst: Instance, post: Post) =>
  !!post.scheduledAt && +post.scheduledAt <= inst.settings.get('restoredAt', 0)

/**
 * A backup has posts as they were then: one due since may have gone out. It counts as sent with no
 * answer, so it is looked up first and never sent again on a guess.
 */
export function afterRestore(inst: Instance) {
  const now = inst.now()
  inst.settings.set('restoredAt', +now)
  const due = inst.db
    .select()
    .from(posts)
    .innerJoin(postTargets, eq(postTargets.postId, posts.id))
    .where(
      and(
        inArray(posts.status, ['scheduled', 'publishing']),
        lte(posts.scheduledAt, now),
        eq(postTargets.status, 'pending'),
        isNull(postTargets.sending),
      ),
    )
    .all()
  for (const { posts: post, post_targets: tg } of due) {
    const sending = tg.remoteParts?.length ?? 0
    if (sending < countOf(inst, post, tg))
      inst.db
        .update(postTargets)
        .set({ sending })
        .where(and(eq(postTargets.postId, post.id), eq(postTargets.channelId, tg.channelId)))
        .run()
  }
}
