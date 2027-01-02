// The ways in which people lay out a plan, each turned into a row for each post.
import { isDate } from '../time'
import { isNetwork, network, wordsIn } from './channels'
import {
  FILES,
  hasRole,
  isOfPosts,
  isOurs,
  isText,
  named,
  NOTHING,
  TEXT,
  THE_DAY,
  TICK,
  TOPIC,
  WHERE,
} from './columns'
import { dayAlone, isDayName, monthIn } from './times'
import { whenIn } from './when'

/** Cells with words, not mostly ticks or names of networks. */
export function isWritten(cells: (string | undefined)[]) {
  const said = cells.flatMap((c) => c?.trim() || [])
  const ticks = said.filter((c) => [TICK, NOTHING, /^no$/i].some((x) => x.test(c)) || isNetwork(c))
  return said.length > 0 && ticks.length * 2 <= said.length
}

/** The networks that a column of pictures is for: "IG image", "Video (Facebook)". */
export function picturesFor(head: string) {
  const words = wordsIn(head).flatMap((w) => {
    // First or last: "in" alone may be short for LinkedIn.
    const [, first, last] = /^(\S+) .*?(\S+)$/.exec(w) ?? []
    if (isNetwork(w) || !first) return [w]
    if (isNetwork(first)) return [first, w.slice(first.length)]
    return isNetwork(last) ? [w.slice(0, -last.length), last] : [w]
  })
  const on = words.filter((w) => w && isNetwork(w))
  const rest = words.filter((w) => w && !isNetwork(w))
  return FILES.test(rest.join(' ').trim()) ? on.map(network) : []
}

/** With a column of words for each network ("Date, Facebook, Instagram"): a row for each of those words. */
export function byNetwork(rows: string[][]) {
  const columns = (r: string[]) =>
    r.flatMap((c, i) => (c.trim() && wordsIn(c).every((w) => !w || isNetwork(w)) ? [i] : []))
  // One alone is enough when it says what it holds: "Instagram caption".
  const top = rows.slice(0, 10).findIndex((r) => {
    const [first, more] = columns(r)
    const words = first !== undefined && / (caption|copy|text)$/i.test(r[first].trim())
    return more !== undefined || (words && !r.some((c) => TEXT.test(named(c))))
  })
  if (top < 0) return rows
  const own = columns(rows[top])
  const under = rows.slice(top + 1)
  // Else this was no row of heads for words.
  const cells = under.flatMap((r) => own.map((i) => r[i]))
  if (cells.some((c) => c?.trim()) && !isWritten(cells)) return rows
  const heads = rows[top]
  const on = own.map((i) => wordsIn(heads[i]).filter(Boolean).map(network))
  // Some networks have pictures of their own, beside or in place of those for all.
  const pictures = heads.flatMap((c, i) => {
    const its = own.includes(i) ? [] : picturesFor(c)
    return its.some((n) => on.flat().includes(n)) ? [{ i, its }] : []
  })
  const rest = (r: string[], isOwn = false) =>
    heads.flatMap((c, i) =>
      own.includes(i) || pictures.some((p) => p.i === i)
        ? []
        : [isOwn && FILES.test(named(c)) ? '' : (r[i] ?? '')],
    )
  return [
    [...rest(heads), 'Text', 'Channel', ...(pictures.length ? ['Image'] : [])],
    ...under.flatMap((r) => {
      const posts = own.flatMap((i, n) => {
        const words = r[i]?.trim()
        const files = pictures
          .filter((p) => p.its.some((x) => on[n].includes(x)))
          .flatMap((p) => r[p.i]?.trim() || [])
          .join('\n')
        return words ? [{ words, files, on: heads[i] }] : []
      })
      return [...Map.groupBy(posts, (p) => `${p.words}\n\n${p.files}`).values()].map((same) => [
        ...rest(r, !!same[0].files),
        same[0].words,
        same.map((p) => p.on).join(),
        ...(pictures.length ? [same[0].files] : []),
      ])
    }),
  ]
}

/**
 * A plan for a month has only the number of the day in each row: the month is the name of its tab, in
 * the title above, or in a column of its own.
 */
export function inMonth(rows: string[][], said: string[]) {
  // "February 2027" alone in a row, above its days.
  const titleIn = (r: string[]) => {
    const [cell, ...more] = r.flatMap((c) => c.trim() || [])
    return !more.length && cell && !/\S\s+\S+\s+\S/.test(cell) && !whenIn(cell) && monthIn(cell)
      ? cell
      : null
  }
  const heads = rows[0]?.map(named) ?? []
  const own = heads.findIndex((c) => /^month$/i.test(c))
  const months = said.map(monthIn)
  const at = heads.findIndex((c, i) => {
    const cells = rows.slice(1).flatMap((r) => (titleIn(r) ? [] : r[i]?.trim() || []))
    // "31?" is of another month in a wall calendar.
    const days = cells.filter((x) => dayAlone(x.replace('?', '')) || whenIn(x)?.d)
    return (
      (THE_DAY.test(c) || /^day$/i.test(c)) &&
      // A note may stand below them.
      days.length * 5 > cells.length * 4 &&
      cells.some(dayAlone)
    )
  })
  if (at < 0) return rows
  let month = months.find(Boolean)
  return rows.flatMap((r, n) => {
    const cell = n && (titleIn(r) ?? (own >= 0 && r[own]?.trim()))
    if (cell) month = monthIn(/^\d+$/.test(cell) ? `${cell}月` : cell)
    const day = n ? dayAlone(r[at] ?? '') : 0
    const date = `${month}-${day}`
    return month && day && isDate(date.replace(/^0000/, '2028').replace(/-(?=\d(?!\d))/g, '-0'))
      ? [r.with(at, date)]
      : n && titleIn(r)
        ? []
        : [r]
  })
}

/** With the names below each other, and a column for each post: the same as a row for each post. Else null. */
export function turned(rows: string[][]) {
  const isName = (c = '') => isOfPosts(named(c))
  const side = [0, 1, 2].find((x) => {
    const names = rows.filter((r) => isName(r[x]))
    return (
      new Set(names.map((r) => named(r[x]))).size > 2 &&
      names.some((r) => isText(named(r[x]))) &&
      names.every((r) => r.filter(isName).length === 1)
    )
  })
  if (side === undefined) return null
  const label = (r: string[]) => r[side]?.trim() ?? ''
  const first = rows.findIndex((r) => isName(r[side]))
  // The next posts may stand below the first ones, with the names again.
  const starts = rows.flatMap((r, i) => (label(r) === label(rows[first]) ? [i] : []))
  const posts = starts.flatMap((from, n) => {
    const own = rows.slice(from, starts[n + 1]).filter(label)
    const above = rows[from - 1]
    // Their days may stand above, without a name.
    if (!own.some((r) => DAY.test(named(label(r)))) && above?.some((c) => whenIn(c)?.d))
      own.unshift(above.with(side, 'Date'))
    const width = Math.max(...own.map((r) => r.length))
    return Array.from({ length: width - side - 1 }, (_, i) =>
      Object.fromEntries(own.map((r) => [label(r), r[side + 1 + i] ?? ''])),
    )
  })
  const heads = [...new Set(posts.flatMap(Object.keys))]
  return [heads, ...posts.map((p) => heads.map((h) => p[h] ?? ''))]
}

/** The tasks of a program for those: one that has no more words than its name is that name. */
export function ofTasks(rows: string[][]) {
  const [heads, ...rest] = rows
  const at = (is: RegExp) => heads.findIndex((c) => is.test(c.trim()))
  const isTodoist = heads[0] === 'TYPE' && at(/^INDENT$/) > 0
  if (isTodoist) return [heads, ...rest.filter((r) => r[0] === 'task')]
  if (at(/^(task id|issue key)$/i) < 0) return rows
  const name = at(/^(task name|name|summary)$/i)
  const words = at(/^(task content|notes|description)$/i)
  if (name < 0 || words < 0) return rows
  // There a label is the only place for a network.
  const label = at(/^(labels|tags)$/i)
  const on = rest.flatMap((r) => wordsIn(r[label] ?? '').filter(Boolean))
  const names = on.length && on.every(isNetwork) ? heads.with(label, 'Channel') : heads
  return [
    names,
    ...rest.map((r) =>
      r[words]?.trim() ? r : heads.map((_, i) => r[i === words ? name : i] ?? ''),
    ),
  ]
}

/** Weeks or days beside each other, each with the same heads, as if they were below each other. */
export function stacked(rows: string[][]) {
  const heads = rows[0].map((c) => c.trim())
  while (heads.at(-1) === '') heads.pop()
  const text = heads.findIndex((c) => TEXT.test(named(c)))
  const wide = heads.indexOf(heads[text], text + 1) - text
  if (wide < 2) return rows
  // What stands before them, such as the channel, is for each.
  const first = heads.findLastIndex((c, i) => i >= wide && c !== heads[i - wide]) + 1 - wide
  const from = Math.max(0, first)
  if (from > text) return rows
  const starts = heads.flatMap((_, i) => (i < from || (i - from) % wide ? [] : [i]))
  return starts.flatMap((i, n) =>
    rows.slice(n ? 1 : 0).map((r) => [...r.slice(0, from), ...r.slice(i, i + wide)]),
  )
}

export const WEEK = /^((week|wk) ?\d+)?$/i

/** A row that only says which day the ones below it are on. */
export const isDay = (r: string[]) =>
  r.some((c) => whenIn(c)?.d) &&
  r.every((c) => !c.trim() || isDayName(c.trim()) || (whenIn(c)?.d && !whenIn(c)?.t))

/** Heads that say when, and where or some more, as in a plan of ideas with no words yet. */
export function isPlan(r: string[]) {
  const names = r.map(named)
  const isKnown = (c: string) => TOPIC.test(c) || isOurs(c) || hasRole(c)
  return (
    names.some((c) => DAY.test(c)) &&
    (names.some((c) => WHERE.test(c)) || names.filter(isKnown).length > 1) &&
    !r.some((c) => whenIn(c))
  )
}

/** Heads over the days of a month, "Date" above 1, 2, 3 and so on. */
export const isMonth = ([heads, ...rows]: string[][]) =>
  heads.some(
    (c, i) => THE_DAY.test(named(c)) && rows.length > 2 && rows.every((r) => dayAlone(r[i] ?? '')),
  )

/** A column with the day a post goes out on, and one with another day. */
export const DAY = /\b(date|day|publish|schedul|when)/i
