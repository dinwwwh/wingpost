import type { Actor } from '../../core/auth/provider'
import type { Instance } from '../../core/instance'
import { nameOf } from './channels'
import type { PostDTO } from './posts'

const names = (inst: Instance, ids: string[]) =>
  ids.map((id) => nameOf(inst, id)).join(', ') || 'no channel'
const snip = (t: string) => {
  const s = t.replace(/\s+/g, ' ').trim()
  return s.length > 60 ? s.slice(0, 57) + '…' : s || '(no text)'
}
const when = (d: Date | null) =>
  d ? d.toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : 'no time'

/** One readable line per post action: who, what and where. */
export function auditPost(
  inst: Instance,
  actor: Actor | null,
  action: string,
  p: PostDTO,
  extra = '',
) {
  const what = `“${snip(p.text)}” on ${names(inst, p.channels)}`
  const verbs: Record<string, string> = {
    'post.draft': `Saved a draft: ${what}`,
    'post.schedule': `Scheduled ${what} for ${when(p.scheduledAt)}`,
    'post.queue': `Added ${what} to the queue at ${when(p.scheduledAt)}`,
    'post.now': `Sent ${what} to publish now`,
    'post.delete': `Deleted the post ${what}`,
    'post.move': `Moved ${what} to ${when(p.scheduledAt)}`,
    'post.retry': `Retried ${what}`,
    'post.published': `Published ${what}`,
    'post.failed': `Could not publish ${what}`,
  }
  inst.audit.add(
    actor,
    action,
    (verbs[action] ?? `${action}: ${what}`) + (extra ? `. ${extra}` : ''),
    p.id,
  )
}

export const channelName = (inst: Instance, id: string) => nameOf(inst, id)

export const auditReply = (
  inst: Instance,
  actor: Actor | null,
  key: string,
  r: { author: string; channelId: string },
  text: string,
) =>
  inst.audit.add(
    actor,
    'inbox.reply',
    `Replied to ${r.author} on ${channelName(inst, r.channelId)}: “${text.slice(0, 60)}”`,
    key,
  )
