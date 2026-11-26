import type { Actor } from '../../core/auth/provider'
import type { Instance } from '../../core/instance'
import { platform } from '../platforms'
import type { PostDTO } from './posts'

const names = (ids: string[]) =>
  ids
    .map((id) => {
      try {
        return platform(id).name
      } catch {
        return id
      }
    })
    .join(', ') || 'no channel'
const snip = (t: string) => {
  const s = t.replace(/\s+/g, ' ').trim()
  return s.length > 60 ? s.slice(0, 57) + '…' : s || '(no text)'
}
const when = (inst: Instance, ms: number | null) =>
  ms ? new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : 'no time'

/** One readable line per post action: who, what and where. */
export function auditPost(
  inst: Instance,
  actor: Actor | null,
  action: string,
  p: PostDTO,
  extra = '',
) {
  const what = `“${snip(p.text)}” on ${names(p.channels)}`
  const verbs: Record<string, string> = {
    'post.draft': `Saved a draft: ${what}`,
    'post.schedule': `Scheduled ${what} for ${when(inst, p.scheduledAt)}`,
    'post.queue': `Added ${what} to the queue at ${when(inst, p.scheduledAt)}`,
    'post.now': `Sent ${what} to publish now`,
    'post.delete': `Deleted the post ${what}`,
    'post.move': `Moved ${what} to ${when(inst, p.scheduledAt)}`,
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

export const channelName = (id: string) => names([id])
