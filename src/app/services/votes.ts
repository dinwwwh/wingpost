import { and, eq } from 'drizzle-orm'

import { UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { said } from '../platforms'
import type { Votes } from '../platforms/types'
import { postTargets } from '../schema'
import { rest, resting } from './background'
import * as channels from './channels'
import { get } from './post-list'

/** Votes read less than this long ago are not asked for again: X bills each read. */
const FRESH_MS = 5 * 60_000
const kept = new Map<string, { at: number; votes: Promise<Votes> }>()

/** How the poll in a post stands on one of the channels it is out on. */
export async function votes(inst: Instance, id: string, channel: string): Promise<Votes> {
  const post = get(inst, id)
  if (!post.poll) throw new UserError('This post has no poll.')
  const tg = post.targets.find((t) => t.channelId === channel && t.status === 'published')
  if (!tg?.remoteId) throw new UserError('The post is not out there.')
  // Without leave to read numbers, or with Analytics turned off, nothing is read.
  const why = channels.cannot(inst, channel, 'analytics')
  if (why) throw new UserError(why)
  const r = channels.row(inst, channel)
  const p = channels.platformOf(inst, channel)
  if (!p.votes) throw new UserError(`${p.name} does not tell an app the votes. See them there.`)
  if (channels.fromOther(inst, r, tg))
    throw new UserError('It went out from the account this channel had before.')

  const key = `${id}|${channel}`
  const now = inst.now().getTime()
  const last = kept.get(key)
  if (last && Math.abs(now - last.at) < FRESH_MS) return last.votes
  if (resting(inst, channel))
    throw new UserError(`${p.name} asked to wait. The votes come once it allows.`)
  const read = async () => {
    const [made = tg.remoteId!] =
      inst.db
        .select({ parts: postTargets.remoteParts })
        .from(postTargets)
        .where(and(eq(postTargets.postId, id), eq(postTargets.channelId, channel)))
        .get()?.parts ?? []
    const ctx = channels.ctxOf(inst, r)
    const found = await p.votes!(ctx, tg.remoteId!, made).catch((e) => {
      rest(inst, ctx, e)
      throw new UserError(said(e, ctx.log))
    })
    if (!found) throw new UserError(`The poll is no longer on ${p.name}.`)
    return found
  }
  const votes = read()
  kept.set(key, { at: now, votes })
  votes.catch(() => kept.get(key)?.votes === votes && kept.delete(key))
  return votes
}
