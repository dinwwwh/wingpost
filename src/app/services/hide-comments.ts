// Comments that are hidden from other people as they come in: a customer's phone number, which
// rivals call, or spam. They still come to the Inbox, as any other.
import { z } from 'zod'

import type { Actor } from '../../core/auth/provider'
import type { Instance } from '../../core/instance'
import { andList, clean } from '../../core/words'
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

/**
 * With the 0 or + it starts with (0912 345 678, +84 912.345.678), or as in America
 * ((555) 123-4567). Not a price (10.500.000) or a date.
 */
const PHONE =
  /(?<![\d.,/-])(?:\(?(?:\+|00?)(?:[\s().-]{0,2}\d){8,14}|(?:1[\s.-])?\(?\d{3}\)?[\s.-]{1,2}\d{3}[\s.-]\d{4})(?!\d)/

/** 𝗙𝗮𝗻𝗰𝘆 letters and 0️⃣9️⃣ as plain ones: spam is written with them to get past such words. */
const plain = (text: string) => text.normalize('NFKC').replace(/[\u{FE0F}\u{20E3}]/gu, '')

/** Letters of these are written without spaces: such a word may stand anywhere. */
const NO_SPACES = /[\p{sc=Han}\p{sc=Hira}\p{sc=Kana}\p{sc=Thai}]/u
const has = (text: string, word: string) =>
  new RegExp(
    NO_SPACES.test(word)
      ? RegExp.escape(word)
      : `(?<![\\p{L}\\p{N}])${RegExp.escape(word)}(?![\\p{L}\\p{N}])`,
    'iu',
  ).test(text)

/** Whether a comment has this word. */
export const says = (said: string, word: string) => has(plain(said), plain(word))

/** Why a comment is to be hidden, or undefined. */
export function whyHide(inst: Instance, said: string) {
  const { numbers, links, words } = rules(inst)
  const text = plain(said)
  if (numbers && PHONE.test(text)) return 'it has a phone number'
  if (links && firstLink(text, true)) return 'it has a link'
  const word = words.find((w) => has(text, plain(w)))
  return word && `it says “${word}”`
}
