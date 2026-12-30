import { and, eq, gt, lte } from 'drizzle-orm'

import type { Instance } from '../../core/instance'
import { shift } from '../../core/time'
import { WILL_NOT } from '../platforms/types'
import { posts } from '../schema'
import { called } from './audit'
import * as channels from './channels'
import { asSaved } from './many-posts'
import { load, type PostDTO } from './post-list'
import { problems } from './post-problems'
import { notify } from './push'
import { when } from './send'
import { queuePaused } from './settings'

/** A channel of the post whose platform charges, and has nothing left to take. */
function noCredits(inst: Instance, p: PostDTO) {
  for (const t of p.targets) {
    const r = t.status === 'pending' && channels.find(inst, t.channelId)
    const why = r && channels.spent(inst, r)
    if (why) return `${why} Then test ${channels.nameOf(inst, r.id)} in Settings.`
  }
}

/**
 * Checks the posts of the next day again: since they were saved, an account may have been turned off
 * or may take less (X Premium ended), its credits may be used up, or a file may be gone. The post
 * says so, and phones hear of it while there is time to change it (`tell`: not of what the person
 * did just now).
 */
export async function lookAhead(inst: Instance, tell = true) {
  if (queuePaused(inst)) return
  const now = inst.now()
  const soon = inst.db
    .select()
    .from(posts)
    .where(
      and(
        eq(posts.status, 'scheduled'),
        gt(posts.scheduledAt, now),
        lte(posts.scheduledAt, shift(now, 24 * 3600_000)),
      ),
    )
    .orderBy(posts.scheduledAt)
    .all()
  const found: { id: string; says: string }[] = []
  for (const p of load(inst, soon)) {
    // Another reason ("Trying again at 3:22 AM") stays.
    if (p.failReason && !p.failReason.startsWith(WILL_NOT)) continue
    const [why = noCredits(inst, p)] = problems(inst, { ...asSaved(p), action: 'schedule' })
    const failReason = why ? `${WILL_NOT}: ${why}` : null
    if (failReason === p.failReason) continue
    inst.db.update(posts).set({ failReason }).where(eq(posts.id, p.id)).run()
    if (why && !p.failReason)
      found.push({
        id: p.id,
        says: `${called(inst, p)}, due ${when(inst, p.scheduledAt!)}: ${why}`,
      })
  }
  const [first, ...more] = found
  if (!first || !tell) return
  await notify(inst, {
    title: more.length ? `${found.length} posts will not go out` : 'A post will not go out',
    body: more.length ? `${first.says} The others are in the Queue.` : first.says,
    url: inst.url(more.length ? 'queue' : `?post=${first.id}`),
    tag: 'look-ahead',
  })
}
