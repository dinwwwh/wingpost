import { isLink } from './columns'
import { inScript } from './sheet-script'
import { inTrello } from './trello'

/**
 * Where a Google Sheet can be had as an Excel file, from the link of it that people copy, or from one
 * published to the web: the tab it names, else every one. Null for any other words.
 */
export function googleSheet(link: string): string | null {
  const [, id] =
    /^https:\/\/docs\.google\.com\/spreadsheets\/(?:u\/\d+\/)?d\/((?:e\/)?[\w-]{20,})(?:[/?#]\S*)?$/.exec(
      link.trim(),
    ) ?? []
  if (!id) return null
  const [, tab] = /[?#&]gid=(\d+)/.exec(link) ?? []
  const as = id.startsWith('e/') ? 'pub?output=xlsx' : 'export?format=xlsx'
  return `https://docs.google.com/spreadsheets/d/${id}/${as}${tab ? `&gid=${tab}` : ''}`
}

/** Where the words of a Google Doc can be had as Markdown, or `as` HTML, from its link: of the tab it names. Null for any other words. */
export function googleDoc(link: string, as = 'md'): string | null {
  const [, id] =
    /^https:\/\/docs\.google\.com\/document\/(?:u\/\d+\/)?d\/([\w-]{20,})(?:[/?#]\S*)?$/.exec(
      link.trim(),
    ) ?? []
  const [, tab] = /[?#&]tab=(t\.\w+)/.exec(link) ?? []
  return id
    ? `https://docs.google.com/document/d/${id}/export?format=${as}${tab ? `&tab=${tab}` : ''}`
    : null
}

/** The id of a database in Notion, or of the page it is on, from its link. Null for any other words. */
export function notionId(link: string): string | null {
  const [, id] =
    /^https:\/\/(?:(?:www|app)\.)?notion\.(?:so|com)\/(?:[^\s?#]*[/-])?([\da-f]{32})(?:[/?#]\S*)?$/i.exec(
      link.trim(),
    ) ?? []
  return id?.toLowerCase() ?? null
}

export type InAirtable = { base: string; table: string; view?: string }
/** A table in Airtable, and the view of it, from its link. Null for any other words. */
export function inAirtable(link: string): InAirtable | null {
  const [, base, table, view] =
    /^https:\/\/(?:www\.)?airtable\.com\/(app\w{14})\/(tbl\w{14})(?:\/(viw\w{14}))?(?:[/?#]\S*)?$/.exec(
      link.trim(),
    ) ?? []
  return base ? { base, table, view } : null
}

/** The same calendar for other apps, from the link Google gives to share or embed one: only of one that everyone may see. */
function googleCalendar({ hostname, pathname, searchParams }: URL) {
  if (hostname !== 'calendar.google.com' || pathname.includes('/ical/')) return null
  let id = searchParams.get('src')
  try {
    id ??= atob(searchParams.get('cid') ?? '')
  } catch {}
  return id
    ? `https://calendar.google.com/calendar/ical/${encodeURIComponent(id)}/public/basic.ics`
    : null
}

/** The address of a calendar, as its app gives it for others. Null for any other words. */
export function inCalendar(link: string): string | null {
  const url = link.trim().replace(/^webcals?:/i, 'https:')
  if (!isLink(url)) return null
  const google = googleCalendar(new URL(url))
  if (google) return google
  // Outlook gives two links: the page, and the one for other apps.
  if (/^https:\/\/outlook\.[\w.]+\/.+\/calendar\.html$/.test(url))
    return url.replace(/html$/, 'ics')
  return url !== link.trim() || new URL(url).pathname.endsWith('.ics') ? url : null
}

/** Whether its link opens it for whoever has it, also where others could not: then it is not shown again. */
export const isSecret = (link: string) => !!(inCalendar(link) ?? inScript(link))

/** What this plan can be read with only. */
export const keyFor = (link: string) =>
  notionId(link) ? 'Notion key' : inAirtable(link) ? 'Airtable token' : null

/** Whether words are nothing but the link of a plan: in Google Sheets, Google Docs, Notion, Airtable or Trello, a calendar, or as a file anywhere. */
export function isSheetLink(words: string) {
  const link = words.trim()
  if (
    googleSheet(link) ||
    inScript(link) ||
    googleDoc(link) ||
    notionId(link) ||
    inTrello(link) ||
    inCalendar(link)
  )
    return true
  if (!isLink(link)) return false
  const { hostname, pathname } = new URL(link)
  return (
    /\.(xlsx|od[st]|csv|tsv)$/i.test(pathname) ||
    /^(www\.)?airtable\.com$/.test(hostname) ||
    (hostname === 'drive.google.com' && pathname.startsWith('/file/d/')) ||
    // Nextcloud, on anyone's server.
    /\/s\/\w{15}(\/download)?\/?$/.test(pathname)
  )
}
