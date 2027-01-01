/**
 * Where the cells of a Google Sheet are as CSV, from the link of it that people copy, or from one
 * published to the web. Null for any other words.
 */
export function googleSheet(link: string): string | null {
  const [, id] =
    /^https:\/\/docs\.google\.com\/spreadsheets\/(?:u\/\d+\/)?d\/((?:e\/)?[\w-]{20,})(?:[/?#]\S*)?$/.exec(
      link.trim(),
    ) ?? []
  if (!id) return null
  const [, tab] = /[?#&]gid=(\d+)/.exec(link) ?? []
  const as = id.startsWith('e/') ? 'pub?output=csv' : 'export?format=csv'
  return `https://docs.google.com/spreadsheets/d/${id}/${as}${tab ? `&gid=${tab}` : ''}`
}
