import { errMsg } from '../../core/errors'
import type { Instance } from '../../core/instance'
import type { Joined } from '../platforms/types'
import { rest, resting } from './background'
import * as channels from './channels'
import { get } from './post-list'

/** Who of those invited to share a post that is out said yes. Nothing where no channel tells. */
export async function joined(inst: Instance, id: string): Promise<Joined[]> {
  const { collaborators, targets } = get(inst, id)
  if (!collaborators.length) return []
  const lists = await Promise.all(
    targets.map(async (t) => {
      const r = channels.find(inst, t.channelId)
      const p = r && channels.platformOf(inst, r.id)
      if (!r || !p?.joined || t.status !== 'published' || !t.remoteId) return []
      if (r.status !== 'ok' || channels.fromOther(inst, r, t) || resting(inst, r.id)) return []
      const ctx = channels.ctxOf(inst, r)
      return p.joined(ctx, t.remoteId).catch((e) => {
        rest(inst, ctx, e)
        ctx.log('collaborators', errMsg(e))
        return []
      })
    }),
  )
  return lists.flat()
}
