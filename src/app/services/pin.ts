import type { Instance } from '../../core/instance'
import { ApiError, platform } from '../platforms'
import { called } from './audit'
import * as channels from './channels'
import { missed } from './post-list'
import { notify } from './push'
import { jobError, outOn, type ToRepost } from './repost'

/** Pins a post that just went out to the top of its channel. Asked twice, it is still pinned once. */
export async function pin(inst: Instance, to: ToRepost) {
  const d = outOn(inst, to)
  // An old backup: something newer may be pinned there by now.
  if (!d || (d.out && missed(inst, d.out))) return
  const ctx = channels.ctxOf(inst, d.r)
  try {
    await platform(d.r.platform).pin!(ctx, d.remoteId)
  } catch (e) {
    // Deleted there meanwhile.
    if (e instanceof ApiError && e.status === 404) return
    throw jobError(inst, ctx, e)
  }
  const on = channels.nameOf(inst, to.channelId)
  inst.audit.add(null, 'post.pin', `Pinned ${called(inst, d.post)} on ${on}`, to.postId)
}

/** No more tries: says so. */
export function pinFailed(inst: Instance, to: ToRepost, why: string) {
  const d = outOn(inst, to)
  if (!d) return
  const line = channels.line(channels.nameOf(inst, to.channelId), why)
  const post = called(inst, d.post)
  inst.audit.add(null, 'post.pin.failed', `Could not pin ${post}. ${line}`, to.postId)
  notify(inst, {
    title: 'A post is out, but not pinned',
    body: `${post}: ${line}`,
    url: inst.url(`?post=${to.postId}`),
    tag: `pin-${to.postId}`,
  }).catch(() => {})
}
