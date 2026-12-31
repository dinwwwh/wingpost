// How people find a business on Google, for Analytics.
import type { Instance } from '../../core/instance'
import * as channels from './channels'
import { keepTold, told } from './told'

export const lookFound = (inst: Instance) => keepTold(inst, 'found', 1, (p, ctx) => p.found!(ctx))

/** The businesses among these channels, with how people found them. */
export const found = (inst: Instance, only?: string[]) =>
  channels.summaries(inst).flatMap((c) => {
    const all = (!only || only.includes(c.id)) && told(inst, 'found', c.id)
    return all ? { id: c.id, name: c.account?.name ?? c.name, ...all } : []
  })
