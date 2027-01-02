// Which tabs of a spreadsheet, or tables of a document, are the plan.
import { zoned } from '../time'
import type { Tab } from './excel'
import { asCells, readSheet } from './read'
import { rowsIn } from './rows'
import { monthIn } from './times'

/** The month a tab is named after, counted from the year 0. 0 for none. */
function monthOfTab(tab: string) {
  const [year, month] = monthIn(tab)?.split('-') ?? []
  return month ? +year * 12 + +month : 0
}

/** The tab with this name. Of a plan with one for each month, those of the months after it too. */
export function followedTabs(tabs: Tab[], name: string) {
  const from = monthOfTab(name)
  return tabs.filter((t) => t.name === name || (from && monthOfTab(t.name) > from))
}

/** Whether a tab is of a month before `today`, in this year where it names none. */
export function isPast(tab: string, today: string) {
  const month = monthOfTab(tab)
  const now = monthOfTab(today.slice(0, 7))
  return month > 0 && month < (month > 12 ? now : ((now - 1) % 12) + 1)
}

/** Which tabs of a spreadsheet have posts, and the one of this month, or with the most that say when or where they go. */
export function withPosts(tabs: Tab[], tz: string, usual?: boolean) {
  const read = tabs.map((tab) => ({ tab, ...readSheet(asCells(tab.csv), tz, usual, tab.name) }))
  const found = read.filter((t) => t.posts.length)
  const sure = found.map((t) => t.posts.filter((p) => p.scheduledAt || p.where).length)
  const [year, month] = zoned(new Date(), tz).date.split('-')
  const now = found.findIndex(
    (t, i) =>
      sure[i] && [`${year}-${+month}`, `0000-${+month}`].includes(monthIn(t.tab.name) ?? ''),
  )
  const most = sure.indexOf(Math.max(...sure))
  return {
    found: found.map((t) => t.tab),
    best: now < 0 ? most : now,
    /** Whether one says what its columns are, or when or where something goes: else it may be any table. */
    isPlan: found.some((t, i) => sure[i] || rowsIn(asCells(t.tab.csv), t.tab.name).hasNames),
  }
}
