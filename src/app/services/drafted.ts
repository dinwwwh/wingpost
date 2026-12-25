import { and, eq, inArray } from 'drizzle-orm'

import type { Actor } from '../../core/auth/provider'
import { errMsg } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { cut } from '../platforms/count'
import { posts } from '../schema'
import { linkTo } from './inbox'
import { notify } from './push'

/** What an agent has just written, by its name. */
type Written = { post: Set<string>; reply: Set<string>; timer?: ReturnType<typeof setTimeout> }
const waiting = new WeakMap<Instance, Map<string, Written>>()

/**
 * An agent wrote a draft, or a reply to look over: phones hear of it once it has written nothing
 * more for as long as a first retry waits (30 seconds), so a week of drafts is one notification.
 */
export function drafted(inst: Instance, { name }: Actor, kind: 'post' | 'reply', id: string) {
  const all = waiting.get(inst) ?? new Map<string, Written>()
  waiting.set(inst, all)
  const w = all.get(name) ?? { post: new Set(), reply: new Set() }
  all.set(name, w)
  w[kind].add(id)
  clearTimeout(w.timer)
  w.timer = setTimeout(() => {
    all.delete(name)
    void tell(inst, name, w).catch((e) => inst.log.warn('push failed', errMsg(e)))
  }, inst.jobs.retryBaseMs).unref()
}

async function tell(inst: Instance, name: string, { post, reply }: Written) {
  // One scheduled or deleted since needs no look.
  const left = inst.db
    .select({ id: posts.id, text: posts.text })
    .from(posts)
    .where(and(inArray(posts.id, [...post]), eq(posts.status, 'draft')))
    .all()
  const what = [
    left.length && (left.length === 1 ? 'a draft' : `${left.length} drafts`),
    reply.size && (reply.size === 1 ? 'a reply' : `${reply.size} replies`),
  ].filter(Boolean)
  if (!what.length) return
  const one = left.length === 1 && left[0]
  await notify(inst, {
    title: `${name} wrote ${what.join(' and ')}`,
    body: (one && !reply.size && cut(one.text, 160)) || 'Look over what it wrote, then send it.',
    url: left.length
      ? inst.url(one ? `?post=${one.id}` : 'queue?filter=draft')
      : reply.size === 1
        ? linkTo(inst, [...reply][0])
        : inst.url('inbox'),
    tag: 'drafted',
    news: true,
  })
}
