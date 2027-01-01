import { UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { fetchPublic, type PublicFile } from '../../core/public-fetch'
import { type Tab, tabsIn } from '../excel'
import { googleSheet } from '../google-sheet'
import { nameIn } from './media'

const MAX = 20_000_000
const nameOf = (f: PublicFile) => nameIn(f.disposition).replace(/\.(xlsx|csv)$/i, '')

/** The name and the cells of a Google Sheet that anyone with its link can open. */
export async function fromSheet(
  inst: Instance,
  link: string,
): Promise<{ name: string; tabs: Tab[] }> {
  const at = googleSheet(link)
  if (!at) throw new UserError('This is not the link of a Google Sheet.')
  const get = (url: string) => fetchPublic(inst, url, MAX).catch(() => null)
  // An Excel file says which day a date is, where CSV has "2/1/2027".
  const excel = await get(at)
  if (excel?.type.includes('spreadsheetml'))
    return { name: nameOf(excel), tabs: await tabsIn(excel) }
  // With many pictures in it, that is too large.
  const csv = await get(at.replace('=xlsx', '=csv'))
  if (csv?.type.startsWith('text/csv'))
    return { name: nameOf(csv), tabs: [{ name: '', csv: await csv.text() }] }
  // Of one that is not shared, it shows the page to sign in, or none.
  throw new UserError(
    'Google does not give this sheet. In Google Sheets, press Share, pick “Anyone with the link”, and paste its link again.',
  )
}
