import type { Music, Poll, ReplyFrom } from '../app/platforms/types'
import type { Repeat } from '../app/time'
import { BASE, type Post } from './lib'

export type M = {
  id: string
  name: string
  kind: string
  alt: string
  path?: string
  width: number | null
  height: number | null
  cover?: number | null
  ai?: boolean
}
/** What a new post starts from: a post as shown. */
export type Copy = Pick<
  Post,
  | 'text'
  | 'thread'
  | 'firstComment'
  | 'overrides'
  | 'channels'
  | 'story'
  | 'carousel'
  | 'poll'
  | 'ai'
  | 'collaborators'
  | 'tags'
  | 'trial'
  | 'music'
  | 'replyFrom'
  | 'warning'
  | 'repeat'
> & {
  media: M[]
}

// Unsent words survive closing the composer by accident (Escape, a tap outside, a reload): a new
// post's, in this tab only (another tab writing a new post has its own), and the changes to a
// saved one (kept only while nobody else has changed that post).
const UNSENT = `${BASE}unsent`
const storeFor = (post: Post | null) => (post ? localStorage : sessionStorage)
export type Unsent = {
  text: string
  thread: string[]
  fc: string
  ov: Record<string, string>
  media: M[]
  story?: boolean
  carousel?: boolean
  poll?: Poll
  ai?: boolean | null
  collabs?: string
  tags?: string
  trial?: boolean
  music?: Music
  replyFrom?: ReplyFrom
  warning?: string
  repeat?: Repeat
  channels?: string[]
  // A new post's time, and its save key once a save was sent: sent again, it is the post it may
  // have made already.
  date?: string
  time?: string
  key?: string
}
const unsentKey = (post: Post | null) => (post ? `${UNSENT}:${post.id}` : UNSENT)
/** The files as kept with unsent words: what the composer shows of them. */
export const files = (ms: M[]) =>
  ms.map(({ id, name, kind, alt, path, width, height, cover, ai }) => ({
    id,
    name,
    kind,
    alt,
    path,
    width,
    height,
    cover,
    ai,
  }))

/** Usernames as typed ("@anna, ben") and as sent, each once. */
export const withAt = (names: string[]) => names.map((name) => `@${name}`).join(' ')
export const usernames = (typed: string) => [
  ...new Set(
    typed
      .toLowerCase()
      .split(/[\s,]+/)
      .map((name) => name.replace(/^@/, ''))
      .filter(Boolean),
  ),
]

export const asSaved = (post: Copy): Unsent => ({
  text: post.text,
  thread: post.thread,
  fc: post.firstComment ?? '',
  ov: post.overrides,
  media: files(post.media),
  story: post.story,
  // Left out when off, as in words kept before there were carousels.
  carousel: post.carousel || undefined,
  poll: post.poll ?? undefined,
  ai: post.ai,
  collabs: withAt(post.collaborators) || undefined,
  tags: withAt(post.tags) || undefined,
  trial: post.trial || undefined,
  music: post.music ?? undefined,
  replyFrom: post.replyFrom ?? undefined,
  warning: post.warning ?? undefined,
  repeat: post.repeat ?? undefined,
  channels: post.channels.toSorted(),
})
export function readUnsent(post: Post | null): Unsent | null {
  try {
    const u = JSON.parse(storeFor(post).getItem(unsentKey(post)) ?? 'null')
    if (!u || !post || u.at === new Date(post.updatedAt).getTime()) return u
    // Changed since only in other ways (moved on the calendar, retried): the words still hold.
    if (JSON.stringify(u.saved) === JSON.stringify(asSaved(post))) return u
    localStorage.removeItem(unsentKey(post)) // its words were changed since: as saved, they win
    return null
  } catch {
    return null
  }
}
/** A deleted post's unsent words go to New post (when that has none of its own): true if moved. */
export function keepAsNew(id: string) {
  try {
    const kept = localStorage.getItem(`${UNSENT}:${id}`)
    localStorage.removeItem(`${UNSENT}:${id}`)
    if (!kept || sessionStorage.getItem(UNSENT)) return false
    sessionStorage.setItem(UNSENT, kept)
    return true
  } catch {
    return false
  }
}
export function writeUnsent(post: Post | null, u: Unsent | null) {
  try {
    const keep = post
      ? u && JSON.stringify(u) !== JSON.stringify(asSaved(post))
      : u &&
        (u.media.length > 0 ||
          [u.text, u.fc, ...u.thread, ...Object.values(u.ov)].some((t) => t?.trim()))
    if (keep)
      storeFor(post).setItem(
        unsentKey(post),
        JSON.stringify({
          ...u,
          at: post && new Date(post.updatedAt).getTime(),
          saved: post && asSaved(post),
        }),
      )
    else storeFor(post).removeItem(unsentKey(post))
  } catch {}
}
