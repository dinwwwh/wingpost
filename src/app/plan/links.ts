import { isLink } from './columns'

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

/** What this plan can be read with only. */
export const keyFor = (link: string) =>
  notionId(link) ? 'Notion key' : inAirtable(link) ? 'Airtable token' : null

/** Whether words are nothing but the link of a plan: in Google Sheets, Google Docs, Notion or Airtable, or as a file anywhere. */
export function isSheetLink(words: string) {
  const link = words.trim()
  if (googleSheet(link) || googleDoc(link) || notionId(link)) return true
  if (!isLink(link)) return false
  const { hostname, pathname } = new URL(link)
  return (
    /\.(xlsx|csv|tsv)$/i.test(pathname) ||
    /^(www\.)?airtable\.com$/.test(hostname) ||
    (hostname === 'drive.google.com' && pathname.startsWith('/file/d/')) ||
    // Nextcloud, on anyone's server.
    /\/s\/\w{15}(\/download)?\/?$/.test(pathname)
  )
}
