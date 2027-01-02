import type { Instance } from '../../core/instance'
import { noSuchPage } from '../../core/public-fetch'
import { firstLink } from '../platforms/count'

/** The first page these words link to that its own site says is not there, of 20 at most. */
export async function deadLink(inst: Instance, words: (string | null)[]) {
  const links = [...new Set(words.flatMap((w) => firstLink(w ?? '', true) ?? []))].slice(0, 20)
  const gone = await Promise.all(links.map((link) => noSuchPage(inst, link)))
  return links.find((_, i) => gone[i])
}
