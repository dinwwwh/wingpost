import type { Instance } from '../../core/instance'
import { said } from '../platforms'
import { rest, resting } from './background'
import * as channels from './channels'

/**
 * People on a channel whose @name or name starts with these words, to mention. Only a help while
 * typing: none when the platform cannot be asked.
 */
export async function find(inst: Instance, channel: string, words: string) {
  const p = channels.platformOf(inst, channel)
  if (!p.people || resting(inst, channel)) return []
  const ctx = channels.ctxFor(inst, channel)
  try {
    return await p.people(ctx, words)
  } catch (e) {
    rest(inst, ctx, e)
    said(e, ctx.log)
    return []
  }
}
