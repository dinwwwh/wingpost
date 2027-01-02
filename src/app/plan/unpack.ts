import { unzipSync } from 'fflate'

import { UserError } from '../../core/errors'

export const DAMAGED = 'This file is damaged. Save it again, and try that one.'
export const TOO_LARGE =
  'This file is far larger than a plan. Keep only the plan in it, and try again.'

/** Far more than any plan with its photos, and than its words: a small file that says it holds more is made to fill the memory. */
const [MOST, MOST_WORDS] = [300_000_000, 50_000_000]

/** Those files in a ZIP whose names are wanted. */
export function unpack(bytes: Uint8Array, isWanted: (name: string) => boolean) {
  let [all, words] = [0, 0]
  return unzipSync(bytes, {
    filter: (f) => {
      all += f.originalSize
      if (/\.(?:xml|rels)$/i.test(f.name)) words += f.originalSize
      if (all > MOST || words > MOST_WORDS) throw new UserError(TOO_LARGE)
      return isWanted(f.name)
    },
  })
}
