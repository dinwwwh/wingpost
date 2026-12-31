import { and, desc, eq, inArray } from 'drizzle-orm'

import type { Actor } from '../../core/auth/provider'
import type { Instance } from '../../core/instance'
import { audit } from '../../core/schema'
import { andList } from '../../core/words'
import { withoutMarkdown } from '../markdown'
import { cut } from '../platforms/count'
import { ownWords, says, unquoted } from '../quotes'
import { media, postMedia, type posts, postTargets } from '../schema'
import { namesOf } from './channels'
import type { PostDTO } from './post-list'
import { tz } from './settings'

const on = (inst: Instance, ids: string[]) =>
  ids.length ? ` on ${andList(namesOf(inst, ids))}` : ''
export const snip = (t: string) => {
  const s = withoutMarkdown(unquoted(t)).replace(/\s+/g, ' ').trim()
  // Whole characters: an emoji is never cut in half.
  return s === cut(s, 60) ? s || '(no text)' : cut(s, 57) + '…'
}
/** These words of a post, or the name of its first photo or video where it has none. */
export const orFile = (inst: Instance, id: string, text: string) =>
  text.trim()
    ? text
    : (inst.db
        .select({ name: media.name })
        .from(postMedia)
        .innerJoin(media, eq(media.id, postMedia.mediaId))
        .where(eq(postMedia.postId, id))
        .orderBy(postMedia.position)
        .get()?.name ?? '')
/** What a post says, as lists name it. */
export function wordsOf(
  inst: Instance,
  p: Pick<typeof posts.$inferSelect, 'id' | 'text' | 'thread' | 'story'> | PostDTO,
) {
  const own =
    'channels' in p
      ? ownWords(p)
      : inst.db
          .select({ text: postTargets.textOverride, asSent: postTargets.asSent })
          .from(postTargets)
          .where(eq(postTargets.postId, p.id))
          .all()
          .map((t) => (t.asSent ? null : t.text))
  const words = says(p.text, own, p.thread) || (p.story ? 'Story' : '')
  // A post just deleted has its files only in `p`.
  return 'channels' in p ? words || (p.media[0]?.name ?? '') : orFile(inst, p.id, words)
}
/** A post by its first words, as notices and the activity log name it. */
export const called = (...a: Parameters<typeof wordsOf>) => `“${snip(wordsOf(...a))}”`
/** In the workspace's time zone, as the app shows times: "Nov 29, 2026, 9:00 AM (Asia/Saigon)". */
function when(inst: Instance, d: Date | null) {
  if (!d) return 'no time'
  const timeZone = tz(inst)
  const at = d.toLocaleString('en-US', {
    timeZone,
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })
  return `${at.replace(/\s/g, ' ')} (${timeZone})`
}

/** One readable line per post action: who, what and where. */
export function auditPost(
  inst: Instance,
  actor: Actor | null,
  action: string,
  p: PostDTO,
  extra = '',
) {
  // Sending it again (now, later, retry) or a failure concerns only the channels it is not out on.
  const left = p.targets.filter((t) => t.status !== 'published').map((t) => t.channelId)
  const all =
    action === 'post.published' || /^post\.(seen|delete|takedown|share|unshare|remark)/.test(action)
  const what = `${called(inst, p)}${on(inst, all || !left.length ? p.channels : left)}`
  const verbs: Record<string, string> = {
    'post.draft': `Saved a draft: ${what}`,
    'post.schedule': `Scheduled ${what} for ${when(inst, p.scheduledAt)}`,
    'post.queue': `Added ${what} to the queue at ${when(inst, p.scheduledAt)}`,
    'post.now': `Sent ${what} to publish now`,
    'post.delete': `Deleted the post ${what}`,
    'post.takedown': `Deleting the post ${what}, taking it down there first`,
    'post.deleted': `Took down and deleted the post ${what}`,
    'post.takedown.failed': `Could not take down the post ${what}`,
    'post.takedown.retry': `Tried again to take down the post ${what}`,
    'post.takedown.hand': `Said the post ${what} was taken down by hand`,
    'post.repeat': `Scheduled ${what} again for ${when(inst, p.scheduledAt)}`,
    'post.story': `Sending ${what} as a story too`,
    'post.story.later': `Scheduled ${what} as a story for ${when(inst, p.scheduledAt)}`,
    'post.move': `Moved ${what} to ${when(inst, p.scheduledAt)}`,
    'post.retry': `Retried ${what}`,
    'post.share': `Shared the preview of ${what}`,
    'post.unshare': `Stopped sharing the preview of ${what}`,
    'post.remark': `Someone with the link looked over ${what}`,
    'post.seen': `Marked ${what} as published`,
    'post.published': `Published ${what}`,
    'post.reword': `Changed the text of the published post ${what}`,
    'post.comment': `Added a comment under ${what}`,
    'post.failed': `Could not publish ${what}`,
  }
  inst.audit.add(
    actor,
    action,
    (verbs[action] ?? `${action}: ${what}`) + (extra ? `. ${extra}` : ''),
    p.id,
  )
}

/** Whether the last one to save this post was an AI agent. */
export const agentWrote = (inst: Instance, id: string) =>
  inst.db
    .select({ by: audit.actorKind })
    .from(audit)
    .where(
      and(
        inArray(audit.action, ['post.draft', 'post.schedule', 'post.queue', 'post.now']),
        eq(audit.target, id),
      ),
    )
    .orderBy(desc(audit.id))
    .get()?.by === 'token'

export const auditReply = (
  inst: Instance,
  actor: Actor | null,
  key: string,
  r: { author: string; channel: string },
  text: string,
  /** Only written, for a person to send. */
  draft = false,
) =>
  inst.audit.add(
    actor,
    draft ? 'inbox.draft' : 'inbox.reply',
    `${draft ? 'Drafted a reply' : 'Replied'} to ${r.author} on ${r.channel}: “${snip(text)}”`,
    key,
  )
