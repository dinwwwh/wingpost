// Comments that are hidden from other people as they come in: a customer's phone number, which
// rivals call, or spam. They still come to the Inbox, as any other.
import { z } from 'zod'

import type { Actor } from '../../core/auth/provider'
import type { Instance } from '../../core/instance'
import { andList, clean, unaccented } from '../../core/words'
import { hasPhone, plain } from '../contact'
import { firstLink } from '../platforms/count'

const KEY = 'hideComments'

/** What a comment has that is hidden. */
type Rules = { numbers: boolean; links: boolean; words: string[] }

export const rules = (inst: Instance) =>
  inst.settings.get<Rules>(KEY, { numbers: false, links: false, words: [] })

export const rulesInput = z.object({
  numbers: z.boolean(),
  links: z.boolean(),
  words: z
    .array(z.string().transform(clean).pipe(z.string().max(100)))
    .max(200, 'Up to 200 words.')
    .transform((all) => [...new Set(all.filter(Boolean))]),
})

export function setRules(inst: Instance, actor: Actor, now: Rules) {
  if (Bun.deepEquals(now, rules(inst))) return now
  inst.settings.set(KEY, now)
  const what = [
    now.numbers && 'a phone number',
    now.links && 'a link',
    now.words.length && (now.words.length > 1 ? `${now.words.length} words` : 'a word'),
  ].filter((x) => typeof x === 'string')
  inst.audit.add(
    actor,
    'settings.inbox',
    what.length
      ? `Set comments to be hidden by themselves: those with ${andList(what)}`
      : 'Turned off hiding comments by themselves',
  )
  return now
}

/** Letters of these are written without spaces: such a word may stand anywhere. */
const NO_SPACES = /[\p{sc=Han}\p{sc=Hira}\p{sc=Kana}\p{sc=Thai}]/u
const has = (text: string, word: string) =>
  new RegExp(
    NO_SPACES.test(word)
      ? RegExp.escape(word)
      : `(?<![\\p{L}\\p{N}])${RegExp.escape(word)}(?![\\p{L}\\p{N}])`,
    'iu',
  ).test(text)

/**
 * Whether a comment has this word. Who writes without accents says "gia" for "giá"; for who writes
 * "gia đình", it is another word.
 */
export function says(said: string, word: string) {
  const text = plain(said)
  return (
    has(text, plain(word)) ||
    (!/\p{M}|[đłøıßæœ]/iu.test(text.normalize('NFD')) && has(text, unaccented(plain(word))))
  )
}

/** Why a comment is to be hidden, or undefined. */
export function whyHide(inst: Instance, said: string) {
  const { numbers, links, words } = rules(inst)
  const text = plain(said)
  if (numbers && hasPhone(said)) return 'it has a phone number'
  if (links && firstLink(text, true)) return 'it has a link'
  const word = words.find((w) => has(text, plain(w)))
  return word && `it says “${word}”`
}
