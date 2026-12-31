import { and, eq, gt, lte } from 'drizzle-orm'

import type { Instance } from '../../core/instance'
import { shift } from '../../core/time'
import { posts } from '../schema'
import { called } from './audit'
import { load } from './post-list'
import { notify } from './push'
import { when } from './send'

/** Until when drafts were told of, epoch ms. */
const TOLD = 'draftsTold'

/** A draft with a day stays one when its time comes: phones hear of it the day before, once. */
export async function draftsDue(inst: Instance) {
  const now = inst.now()
  const until = shift(now, 24 * 3600_000)
  const from = Math.max(+now, inst.settings.get(TOLD, 0))
  inst.settings.set(TOLD, +until)
  const due = inst.db
    .select()
    .from(posts)
    .where(
      and(
        eq(posts.status, 'draft'),
        gt(posts.scheduledAt, new Date(from)),
        lte(posts.scheduledAt, until),
      ),
    )
    .orderBy(posts.scheduledAt)
    .all()
  const [first, ...more] = load(inst, due)
  if (!first) return
  const says = `${called(inst, first)} is planned for ${when(inst, first.scheduledAt!)}.`
  await notify(inst, {
    title: more.length ? `${due.length} drafts are not scheduled` : 'A draft is not scheduled',
    body: `${says} ${more.length ? 'They stay drafts' : 'It stays a draft'} until you schedule ${more.length ? 'them' : 'it'}.`,
    url: inst.url(more.length ? 'queue?filter=draft' : `?post=${first.id}`),
    tag: 'drafts-due',
    about: 'news',
  })
}
