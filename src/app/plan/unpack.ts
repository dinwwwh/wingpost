import { unzipSync } from 'fflate'

/** Far more than any plan with its photos, and than its words: a small file that says it holds more is made to fill the memory. */
const [MOST, MOST_WORDS] = [300_000_000, 50_000_000]

/** Those files in a ZIP whose names are wanted. */
export function unpack(bytes: Uint8Array, isWanted: (name: string) => boolean) {
  let [all, words] = [0, 0]
  return unzipSync(bytes, {
    filter: (f) => {
      all += f.originalSize
      if (f.name.endsWith('.xml')) words += f.originalSize
      if (all > MOST || words > MOST_WORDS) throw new Error('This file is too large.')
      return isWanted(f.name)
    },
  })
}
