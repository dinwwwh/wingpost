import type { Actor } from '../../core/auth/provider'
import { UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { byName, shown } from '../../core/words'
import { isName, MATRIX_NAME, NAMED_ON, type Person, sameName } from '../from-channel'
import { companyIn, companyText } from '../platforms/companies'
import { nameFrom } from '../profile-link'
import { general } from './settings'

const MAX = 500

/** Keeps who `@name` is on each platform, in place of what was kept under that name. */
export function save(inst: Instance, actor: Actor, { name, on }: Person) {
  if (!isName(name)) throw new UserError('Use one word of letters and digits for the name.')
  const handles: Record<string, string> = {}
  for (const [look, typed] of Object.entries(on)) {
    const words = shown(typed)
    const handle = look === 'linkedin' ? words.replace(/^@/, '') : nameFrom(words, look)
    if (!handle || !(look in NAMED_ON)) continue
    if (look === 'linkedin') {
      const company = companyIn(handle)
      if (!company)
        throw new UserError(
          'For LinkedIn, enter the name of the company there and the address of its page, such as https://www.linkedin.com/company/1035.',
        )
      handles[look] = companyText(company)
      continue
    }
    if (look === 'nostr' && !/^(?:npub|nprofile)1[0-9a-z]{50,}$/.test(handle))
      throw new UserError('For Nostr, enter their public key. It starts with npub1.')
    if (look === 'matrix') {
      if (!new RegExp(`^${MATRIX_NAME}$`).test(`@${handle}`))
        throw new UserError('For Matrix, enter their whole name, such as @bob:matrix.org.')
      // A link with a number of the account instead of its name.
    } else if (/[\s/]|^did:|^UC[\w-]{22}$/.test(handle))
      throw new UserError(`Enter the @name alone, not “${typed.trim()}”.`)
    handles[look] = handle
  }
  if (!Object.keys(handles).length) throw new UserError('Enter the name on one platform or more.')
  const others = general(inst).people.filter((p) => !sameName(p.name, name))
  if (others.length >= MAX) throw new UserError(`You have ${MAX} names. Delete one first.`)
  const people = [...others, { name, on: handles }]
  inst.settings.set(
    'people',
    people.toSorted((a, b) => byName(a.name, b.name)),
  )
  inst.audit.add(actor, 'settings.people', `Set who @${name} is on each platform`)
  return { name }
}

export function remove(inst: Instance, actor: Actor, name: string) {
  const { people } = general(inst)
  const left = people.filter((p) => !sameName(p.name, name))
  if (left.length < people.length) {
    inst.settings.set('people', left)
    inst.audit.add(actor, 'settings.people', `Deleted who @${name} is on each platform`)
  }
  return { count: left.length }
}
