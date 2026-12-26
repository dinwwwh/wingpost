// What is on an Instagram profile now, for the Calendar's Grid.
import { errMsg, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { fetchPublic } from '../../core/public-fetch'
import * as channels from './channels'

/** The newest posts on the profile, made here or not. */
export async function profile(inst: Instance, channel: string) {
  const p = channels.platformOf(inst, channel)
  if (!p.profile) throw new UserError(`${p.name} has no profile grid.`)
  const ctx = channels.ctxFor(inst, channel)
  return channels.told(ctx, p.profile(ctx))
}

/**
 * A small copy of a post's picture, or null. Its address at Instagram ends after a while, so it is
 * asked for each time; the browser keeps the copy.
 */
export async function picture(inst: Instance, channel: string, id: string) {
  const p = channels.platformOf(inst, channel)
  const ctx = channels.ctxFor(inst, channel)
  try {
    const from = await p.profilePicture?.(ctx, id)
    if (!from) return null
    const got = await fetchPublic(inst, from, 10_000_000)
    return await new Bun.Image(await got.bytes(), { maxPixels: 40_000_000 })
      .resize(360, 480, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 80 })
      .blob()
  } catch (e) {
    ctx.log('profile picture', errMsg(e))
    return null
  }
}
