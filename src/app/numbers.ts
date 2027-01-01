// The numbers of Analytics as a table: to download, or for a spreadsheet that reads them by link.
import { unparse } from 'papaparse'

import { zoned } from './time'

type Channel = { id: string; name: string; account?: { name: string } | null }
type Numbers = {
  each?: {
    channelId: string
    at: Date
    text: string
    url: string | null
    labels?: string[]
    impressions: number
    engagements: number
    likes: number
    reposts: number
    replies: number
    saves: number
    clicks: number
    watchedSeconds: number | null
    skippedPercent: number | null
  }[]
  noImpressions: string[]
  followers: { name: string; account: string | null; days: { day: string; count: number }[] }[]
}

/** A table as CSV: with the names of its columns also when it has no rows. */
export const asCsv = (fields: string[], data: unknown[][]) =>
  // A post that starts with "=" stays text in a spreadsheet. (Papa Parse's own check, `true`,
  // misses one of several lines.)
  unparse({ fields, data }, { escapeFormulae: /^[=+\-@\t\r]/ })

/** A row for each post on each channel. */
export function postsCsv(
  { each = [], noImpressions }: Numbers,
  channels: Channel[],
  tz: string,
  labels: boolean,
) {
  const rows = each.map((t) => {
    const c = channels.find((x) => x.id === t.channelId)
    const at = zoned(t.at, tz)
    return [
      `${at.date} ${at.time}`,
      c?.name,
      c && (c.account?.name ?? c.name),
      t.text,
      t.url,
      ...(labels ? [t.labels?.join(', ')] : []),
      // Empty, not 0, for a platform that does not count them.
      c && noImpressions.includes(c.name) ? null : t.impressions,
      t.engagements,
      t.likes,
      t.reposts,
      t.replies,
      t.saves,
      t.clicks,
      t.watchedSeconds,
      t.skippedPercent,
    ]
  })
  const heads = ['Date', 'Channel', 'Account', 'Post', 'Link', ...(labels ? ['Labels'] : [])]
  const counts = ['Impressions', 'Engagements', 'Likes', 'Reposts', 'Replies', 'Saves', 'Clicks']
  return asCsv([...heads, ...counts, 'Watched (seconds)', 'Skipped (%)'], rows)
}

/** A row for each channel and day. */
export const followersCsv = ({ followers }: Numbers) =>
  asCsv(
    ['Date', 'Channel', 'Account', 'Followers'],
    followers.flatMap((f) =>
      f.days.map((x) => [x.day, f.name, f.account ?? f.name, x.count] as unknown[]),
    ),
  )
