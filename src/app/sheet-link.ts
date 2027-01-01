import { isLink } from './sheet'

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

/** The id of a database in Notion, or of the page it is on, from its link. Null for any other words. */
export function notionId(link: string): string | null {
  const [, id] =
    /^https:\/\/(?:(?:www|app)\.)?notion\.(?:so|com)\/(?:[^\s?#]*[/-])?([\da-f]{32})(?:[/?#]\S*)?$/i.exec(
      link.trim(),
    ) ?? []
  return id?.toLowerCase() ?? null
}

/** Whether words are nothing but the link of a plan: in Google Sheets or Notion, or as a file anywhere. */
export function isSheetLink(words: string) {
  const link = words.trim()
  if (googleSheet(link) || notionId(link)) return true
  if (!isLink(link)) return false
  const { hostname, pathname } = new URL(link)
  return (
    /\.(xlsx|csv|tsv)$/i.test(pathname) ||
    (hostname === 'drive.google.com' && pathname.startsWith('/file/d/')) ||
    // Nextcloud, on anyone's server.
    /\/s\/\w{15}(\/download)?\/?$/.test(pathname)
  )
}
