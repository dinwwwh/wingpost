import { UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { fetchPublic } from '../../core/public-fetch'
import { googleSheet } from '../google-sheet'

/** The cells of a Google Sheet that anyone with its link can open, as CSV. */
export async function fromSheet(inst: Instance, link: string) {
  const at = googleSheet(link)
  if (!at) throw new UserError('This is not the link of a Google Sheet.')
  // Of one that is not shared, it shows the page to sign in, or none.
  const file = await fetchPublic(inst, at, 5_000_000).catch(() => null)
  if (!file?.type.startsWith('text/csv'))
    throw new UserError(
      'Google does not give this sheet. In Google Sheets, press Share, pick “Anyone with the link”, and paste its link again.',
    )
  return file.text()
}
