// What is on an Instagram profile now, for the Calendar's Grid.
import { errMsg, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { fetchPublic } from '../../core/public-fetch'
import type { OnProfile } from '../platforms/types'
import * as channels from './channels'

/** The last list read of each profile, for its pictures. */
const lists = new WeakMap<Instance, Map<string, Promise<OnProfile[]>>>()

/** The newest posts on the profile, made here or not. */
export async function profile(inst: Instance, channel: string) {
  const p = channels.platformOf(inst, channel)
  if (!p.profile) throw new UserError(`${p.name} has no profile grid.`)
  const ctx = channels.ctxFor(inst, channel)
  const list = p.profile(ctx)
  const all = lists.get(inst) ?? new Map()
  lists.set(inst, all.set(channel, list))
  return channels.told(ctx, list)
}

/** A small copy of a picture at a public address. */
export async function smaller(inst: Instance, from: string) {
  const got = await fetchPublic(inst, from, 10_000_000)
  return new Bun.Image(await got.bytes(), { maxPixels: 40_000_000 })
    .resize(360, 480, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 80 })
    .blob()
}

/**
 * A small copy of a post's picture, or null. Its address at Instagram ends after a while, so it is
 * asked for each time; the browser keeps the copy.
 */
export async function picture(inst: Instance, channel: string, id: string) {
  try {
    const p = channels.platformOf(inst, channel)
    const from = p.profilePicture
      ? await p.profilePicture(channels.ctxFor(inst, channel), id)
      : (await (lists.get(inst)?.get(channel) ?? profile(inst, channel))).find((x) => x.id === id)
          ?.picture
    if (!from) return null
    return await smaller(inst, from)
  } catch (e) {
    inst.log.warn(`[${channel}] profile picture`, errMsg(e))
    return null
  }
}
