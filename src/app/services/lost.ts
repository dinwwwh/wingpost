import { sha256 } from '../../core/auth/tokens'
import type { Instance } from '../../core/instance'
import { shift } from '../../core/time'
import { type Platform, platform, type PlatformCtx } from '../platforms'
import { textFor } from '../platforms/count'
import type { posts, postTargets } from '../schema'
import * as channels from './channels'
import { mediaOf } from './posts'

// An item sent whose answer never came (a timeout, a crash) may be out. Here a platform is asked.

type Post = typeof posts.$inferSelect
type Target = typeof postTargets.$inferSelect

/** The words of each item a channel gets, in order: the post, its thread, then the first comment. */
export function itemsOf(p: Platform, post: Post, tg: Pick<Target, 'textOverride'>): string[] {
  // A story is its photo or video: its text stays here, as a note.
  if (post.story) return ['']
  const texts = textFor(p.threads, tg.textOverride ?? post.text, post.thread)
  if (p.firstComment && post.firstComment?.trim()) texts.push(post.firstComment)
  return texts
}

/**
 * The same on every try of an item, and new once its words change: an item edited, or another
 * moved into its place (one taken off), is a new post, not the one sent before at that place.
 */
export const keyOf = (post: Post, channelId: string, i: number, text = '') =>
  `${post.createdAt.getTime()}|${post.id}.${channelId}|${i}|${sha256(text).slice(0, 12)}`

/**
 * Looks up the item this channel was sent last (`tg.sending`): its id there, null when it is safe
 * to send again, undefined when the platform cannot tell.
 */
export async function find(inst: Instance, ctx: PlatformCtx, post: Post, tg: Target) {
  const p = platform(channels.row(inst, tg.channelId).platform)
  const i = tg.sending!
  const text = itemsOf(p, post, tg)[i] ?? ''
  return p.find?.(ctx, {
    i,
    key: keyOf(post, tg.channelId, i, text),
    text,
    files: !i && mediaOf(inst, [post.id]).length > 0,
    story: post.story,
    // A minute before: the two clocks may differ.
    since: shift(post.scheduledAt ?? post.createdAt, -60_000),
    done: tg.remoteParts ?? [],
  })
}

/** What to keep once it is found: the part is out, from the account the channel has now. */
export function foundAs(inst: Instance, tg: Target, id: string): Partial<Target> {
  const remoteParts = [...(tg.remoteParts ?? [])]
  remoteParts[tg.sending!] = id
  return {
    sending: null,
    remoteParts,
    remoteId: remoteParts[0],
    ...(tg.sending === 0 && {
      publishedAt: inst.now(),
      accountId: channels.row(inst, tg.channelId).accountId,
    }),
  }
}
