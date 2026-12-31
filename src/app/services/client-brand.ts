import type { Actor } from '../../core/auth/provider'
import { UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { named } from './settings'

// The pages behind the links you send show your name and logo, not Wingpost's.

/** The logo as a PNG in base64: apart from what is read of it for every page. */
const PNG = 'logoPng'
/** Since when, so a new one has another address, and whether it is wide: then it has the name in it. */
type Logo = { at: number; wide: boolean }
/** Under `p/`, which a sign-in page in front lets past anyway. */
export const LOGO_PATH = 'p/logo.png'

export function logoOf(inst: Instance) {
  const logo = inst.settings.get<Logo | null>('logo', null)
  return logo && { src: `${LOGO_PATH}?v=${logo.at}`, wide: logo.wide }
}
export const logoFile = (inst: Instance) =>
  Buffer.from(inst.settings.get(PNG, ''), 'base64') as Uint8Array<ArrayBuffer>

/** Who a page is from, for someone with a link to it. */
export const from = (inst: Instance) => ({ name: named(inst), logo: logoOf(inst) })
export type From = ReturnType<typeof from>

/** `picture` is a file in base64; null takes the logo away. */
export async function setLogo(inst: Instance, actor: Actor, picture: string | null) {
  const had = !!logoOf(inst)
  if (picture === null) {
    if (!had) return { ok: true }
    inst.settings.delete('logo')
    inst.settings.delete(PNG)
  } else {
    // As large as it is ever shown, on a sharp screen.
    const small = await new Bun.Image(Buffer.from(picture, 'base64'), { maxPixels: 50_000_000 })
      .resize(800, 256, { fit: 'inside', withoutEnlargement: true })
      .png()
      .bytes()
      .catch(() => null)
    if (!small) throw new UserError('This picture cannot be read. Pick a PNG or JPEG.')
    const { width, height } = await new Bun.Image(small).metadata()
    inst.settings.set(PNG, Buffer.from(small).toString('base64'))
    inst.settings.set('logo', { at: +inst.now(), wide: width > height * 2 } satisfies Logo)
  }
  inst.audit.add(
    actor,
    'settings.logo',
    `${picture === null ? 'Took away' : had ? 'Changed' : 'Added'} the logo on the pages others open`,
  )
  return { ok: true }
}
