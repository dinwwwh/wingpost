import type { Actor } from '../../core/auth/provider'
import { UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { snip } from './audit'

const MAX = 100

/** Words kept to use again in posts and replies, the newest first. */
export const list = (inst: Instance) => inst.settings.get<string[]>('savedTexts', [])

export function save(inst: Instance, actor: Actor, text: string) {
  const all = list(inst)
  if (all.includes(text)) return { count: all.length }
  if (all.length >= MAX)
    throw new UserError(`You have ${MAX} saved texts. Delete one you no longer use first.`)
  inst.settings.set('savedTexts', [text, ...all])
  inst.audit.add(actor, 'settings.texts', `Saved the text “${snip(text)}” to use again`)
  return { count: all.length + 1 }
}

export function remove(inst: Instance, actor: Actor, text: string) {
  const all = list(inst)
  const left = all.filter((t) => t !== text)
  if (left.length < all.length) {
    inst.settings.set('savedTexts', left)
    inst.audit.add(actor, 'settings.texts', `Deleted the saved text “${snip(text)}”`)
  }
  return { count: left.length }
}
