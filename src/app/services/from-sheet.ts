import { errMsg, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { fetchPublic } from '../../core/public-fetch'
import { type Tab, tabsIn } from '../plan/excel'
import { googleDoc, googleSheet, inAirtable, isSheetLink, keyFor, notionId } from '../plan/links'
import { isNoText, wordsOf } from '../words-of'
import { fromAirtable } from './airtable'
import { tablesOfDoc } from './from-doc'
import { openLink } from './links'
import { nameIn, plain } from './media'
import { fromNotion } from './notion'

const MAX = 20_000_000
const withoutEnd = (name: string) => name.replace(/\.(xlsx|csv|tsv)$/i, '')
const nameOf = (disposition: string) => withoutEnd(nameIn(disposition))

/** The name and the cells of a spreadsheet that anyone with its link can open, or one in Notion or Airtable, for a key. */
export async function fromSheet(
  inst: Instance,
  link: string,
  key?: string,
): Promise<{ name: string; tabs: Tab[] }> {
  if (!isSheetLink(link)) throw new UserError('This is not the link of a spreadsheet.')
  const needs = keyFor(link)
  if (needs && !key) throw new UserError(`Paste your ${needs}.`)
  const notion = notionId(link)
  if (notion) return fromNotion(inst, notion, key!)
  const airtable = inAirtable(link)
  if (airtable) return fromAirtable(inst, airtable, key!)
  if (/^https?:\/\/(www\.)?airtable\.com\//.test(link.trim()))
    throw new UserError(
      'This is the link of something you share or of an interface. Open the table itself in Airtable, and copy the address of that page.',
    )
  if (googleDoc(link)) return tablesOfDoc(inst, link)
  const google = googleSheet(link)
  return google ? fromGoogle(inst, google) : fromFile(inst, link.trim())
}

async function fromGoogle(inst: Instance, at: string) {
  const get = (url: string) => fetchPublic(inst, url, MAX).catch(() => null)
  // An Excel file says which day a date is, where CSV has "2/1/2027".
  const excel = await get(at)
  if (excel?.type.includes('spreadsheetml'))
    return { name: nameOf(excel.disposition), tabs: await tabsIn(excel) }
  // With many pictures in it, that is too large.
  const csv = await get(at.replace('=xlsx', '=csv'))
  if (csv?.type.startsWith('text/csv'))
    return { name: nameOf(csv.disposition), tabs: [{ name: '', csv: await csv.text() }] }
  // Of one that is not shared, it shows the page to sign in, or none.
  throw new UserError(
    'Google does not give this sheet. In Google Sheets, press Share, pick “Anyone with the link”, and paste its link again.',
  )
}

async function fromFile(inst: Instance, link: string) {
  const res = await openLink(inst, link, MAX).catch((e) => {
    throw new UserError(`Could not open ${link}. ${errMsg(e)}`, 'BAD_REQUEST', undefined, e)
  })
  const file = new Blob([await res.arrayBuffer()])
  const last = new URL(link).pathname.split('/').at(-1)!
  const name = nameOf(res.headers.get('content-disposition') ?? '') || withoutEnd(plain(last))
  // An Excel file is a ZIP.
  if ((await file.slice(0, 2).text()) === 'PK') {
    const tabs = await tabsIn(file).catch(() => null)
    if (tabs) return { name, tabs }
  } else {
    const csv = await wordsOf(file)
    if (!isNoText(csv)) return { name, tabs: [{ name: '', csv }] }
  }
  throw new UserError(
    'Wingpost cannot read this file. Save it as an Excel file (.xlsx) without a password, or as “CSV UTF-8”.',
  )
}
