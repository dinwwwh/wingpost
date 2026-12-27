import { UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { type Platform, type PlatformCtx, said } from '../platforms'
import { rest, resting } from './background'
import * as channels from './channels'

/** Asks a channel something for a person who waits for it: they are told when that fails. */
export async function asked<T>(
  inst: Instance,
  channel: string,
  read: (p: Platform, ctx: PlatformCtx) => T | Promise<T>,
): Promise<T> {
  const r = channels.row(inst, channel)
  const p = channels.platformOf(inst, channel)
  if (resting(inst, channel))
    throw new UserError(`${p.name} asked to wait. Try again in some minutes.`)
  const ctx = channels.ctxOf(inst, r)
  try {
    return await read(p, ctx)
  } catch (e) {
    rest(inst, ctx, e)
    throw new UserError(said(e, ctx.log))
  }
}
