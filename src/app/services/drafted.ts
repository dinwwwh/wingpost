import { and, eq, inArray } from 'drizzle-orm'

import type { Actor } from '../../core/auth/provider'
import { errMsg } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { withoutMarkdown } from '../markdown'
import { cut } from '../platforms/count'
import { posts } from '../schema'
import { linkTo } from './inbox'
import { notify } from './push'

/** What an agent has just written, someone with Draft access, or a blog's feed, by its name. */
type Written = {
  /** Whose own device needs no word of it. */
  session?: string
  post: Set<string>
  reply: Set<string>
  timer?: ReturnType<typeof setTimeout>
}
const waiting = new WeakMap<Instance, Map<string, Written>>()

/**
 * A draft was written for you, or a reply to look over: phones hear of it once nothing was written
 * more for as long as a first retry waits (30 seconds), so a week of drafts is one notification.
 */
export function drafted(
  inst: Instance,
  name: string,
  kind: 'post' | 'reply',
  ids: string[],
  session?: string,
) {
  const all = waiting.get(inst) ?? new Map<string, Written>()
  waiting.set(inst, all)
  const w: Written = all.get(name) ?? { session, post: new Set(), reply: new Set() }
  all.set(name, w)
  for (const id of ids) w[kind].add(id)
  clearTimeout(w.timer)
  w.timer = setTimeout(() => {
    all.delete(name)
    void tell(inst, name, w).catch((e) => inst.log.warn('push failed', errMsg(e)))
  }, inst.jobs.retryBaseMs).unref()
}

/** The same for someone signed in with Draft access, who cannot send it: you do. */
export function draftedBy(inst: Instance, by: Actor, kind: 'post' | 'reply', ids: string[]) {
  if (by.kind === 'session' && by.scope === 'draft') drafted(inst, by.name, kind, ids, by.id)
}

async function tell(inst: Instance, name: string, { session, post, reply }: Written) {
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
  const alone = left.length + reply.size === 1
  await notify(
    inst,
    {
      title: `${name} wrote ${what.join(' and ')}`,
      body:
        (one && alone && cut(withoutMarkdown(one.text), 160)) ||
        (alone ? 'Look it over, then send it.' : 'Look them over, then send them.'),
      url: left.length
        ? inst.url(one ? `?post=${one.id}` : 'queue?filter=draft')
        : reply.size === 1
          ? linkTo(inst, [...reply][0])
          : inst.url('inbox'),
      // Each on its own: a blog's drafts do not take the place of an agent's.
      tag: `drafted-${name}`,
      about: 'news',
    },
    { not: session },
  )
}
