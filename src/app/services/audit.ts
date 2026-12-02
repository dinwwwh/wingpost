import { BRAND } from '../../brand'
import type { Actor } from '../../core/auth/provider'
import type { Instance } from '../../core/instance'
import { cut } from '../platforms/count'
import { nameOf, namesOf } from './channels'
import type { PostDTO } from './posts'
import { tz } from './settings'

const on = (inst: Instance, ids: string[]) =>
  ids.length ? ` on ${new Intl.ListFormat('en').format(namesOf(inst, ids))}` : ''
const snip = (t: string) => {
  const s = t.replace(/\s+/g, ' ').trim()
  // Whole characters: an emoji is never cut in half.
  return s === cut(s, 60) ? s || '(no text)' : cut(s, 57) + '…'
}
/** In the workspace's time zone, as the app shows times: "Nov 29, 2026, 9:00 AM (Asia/Saigon)". */
function when(inst: Instance, d: Date | null) {
  if (!d) return 'no time'
  const timeZone = tz(inst)
  const at = d.toLocaleString('en-US', { timeZone, dateStyle: 'medium', timeStyle: 'short' })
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
  const ids =
    action === 'post.published' || action === 'post.delete' || !left.length ? p.channels : left
  const what = `“${snip(p.text)}”${on(inst, ids)}`
  // Deleting a post here never takes it down where it is out already.
  const live = p.targets
    .filter((t) => t.status === 'published' || t.remoteId)
    .map((t) => t.channelId)
  const verbs: Record<string, string> = {
    'post.draft': `Saved a draft: ${what}`,
    'post.schedule': `Scheduled ${what} for ${when(inst, p.scheduledAt)}`,
    'post.queue': `Added ${what} to the queue at ${when(inst, p.scheduledAt)}`,
    'post.now': `Sent ${what} to publish now`,
    'post.delete': live.length
      ? `Deleted the post ${what} from ${BRAND.name}. It stays live${on(inst, live)}`
      : `Deleted the post ${what}`,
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
    `Replied to ${r.author} on ${nameOf(inst, r.channelId)}: “${snip(text)}”`,
    key,
  )
