import { isNetwork } from './channels'
import { hasRole, named, TEXT } from './columns'
import { dayAlone, dayOfWeek, isDayName, monthIn, saidTime } from './times'
import { whenIn } from './when'

const isDate = (c: string) => dayAlone(c) > 0 || (!!whenIn(c)?.d && !whenIn(c)?.t)
const TIME = /^(\d{1,2}(?::\d\d)? ?[ap]m|\d{1,2}[:h]\d\d)(?:\s*[-–—:|]\s*|\s+)(?=\S)/i
/** What a template says where nothing is filled in yet. */
const EMPTY =
  /^(platform|channel|topic|notes?|caption|content|post|text|title|image|link|hashtags?|time)$/i
/** The name of a part of a post, such as "Status". */
const isPart = (c: string) => EMPTY.test(c) || hasRole(named(c))
const ON = /^([^:\n–—]{1,20}?)\s*(?:[:–—]\s*|\s-\s+|$)/

/** What one day says: "9am Rye is back", or "Facebook: Rye" and "X: Oats" below each other. */
function postsIn(cell: string, label: string) {
  const all = [{ Channel: isNetwork(label) ? label : '', Post: '' }]
  for (const line of cell.split('\n')) {
    const [start, on] = ON.exec(line.trim()) ?? []
    if (on && isNetwork(on)) all.push({ Channel: on, Post: line.trim().slice(start!.length) })
    else all.at(-1)!.Post += `\n${line}`
  }
  return all.flatMap(({ Channel, Post }) => {
    const words = Post.trim()
    const [start = '', time = saidTime(label, true) ?? ''] = TIME.exec(words) ?? []
    return words ? [{ Channel, Time: time, Post: words.slice(start.length) }] : []
  })
}

type Row = Record<string, string>
/** Only pictures or links. */
const isPicture = ({ Post }: Row) =>
  Post.replace(/\[photo[^\][\n]*\]/g, '')
    .split(/\s+/)
    .every((word) => !word || /^https?:\/\//.test(word))
/** A picture or link in a cell of its own goes with the words above it, or below it where it comes first. */
function withPictures(day: Row[]) {
  const isFirst = !!day[0] && isPicture(day[0])
  const posts: Row[] = []
  // Those whose words are still to come.
  let ahead: Row[] = []
  const join = (to: Row | undefined, pictures: Row[]) => {
    for (const p of pictures)
      if (to && to.Channel === p.Channel) to.Post += `\n${p.Post}`
      else posts.push(p)
  }
  for (const p of day)
    if (isPicture(p)) {
      if (isFirst) ahead.push(p)
      else join(posts.at(-1), [p])
    } else {
      posts.push(p)
      join(p, ahead)
      ahead = []
    }
  // None below the last ones: they are of the post above.
  join(posts.at(-1), ahead)
  return posts
}
/** "Monday" or "Mon 5 Jan", and the days of a week as dates. */
const isHead = (c: string) =>
  isDayName(c.trim()) || isDayName(c.trim().split(/[\s,]/)[0]) || ISO.test(c.trim())
const DAY = 86_400_000
const ISO = /^\d{4}-\d\d-\d\d$/
function isTop(r: string[]) {
  const days = [...new Set(r.map((c) => c.trim()).filter(isHead))]
  const names = days.filter((c) => !ISO.test(c) && (isDayName(c) || isDate(c)))
  const inARow = days.every((c, i) => !i || Date.parse(c) - Date.parse(days[i - 1]) === DAY)
  return names.length > 4 || (days.length > 4 && inARow)
}

/** Months side by side, each with its name above its days, as months below each other. */
function belowEachOther(rows: string[][]) {
  const top = rows.findIndex(isTop)
  const names = rows[top - 1]?.filter((c) => monthIn(c)) ?? []
  if (names.length < 2) return rows
  const heads = rows[top].map((c) => c.trim())
  const first = heads.find(isHead)
  const starts = heads.flatMap((c, i) => (c === first ? [i] : []))
  if (starts.length !== names.length) return rows
  return starts.flatMap((at, n) =>
    rows.map((r, i) => {
      const end = starts[n + 1] ?? rows[top].length
      const days = Array.from({ length: end - at }, (_, x) => r[at + x] ?? '')
      // "Facebook" before a row is for each month.
      const isLabel = !n || (i > top && !monthIn(r.slice(0, starts[0]).join(' ')))
      return [...r.slice(0, starts[0]).map((c) => (isLabel ? c : '')), ...days]
    }),
  )
}

/**
 * A plan laid out like a calendar on the wall, Monday to Sunday across and the posts of each day below
 * it, as a row for each post. `above` is what stands over it, such as the month.
 */
export function fromWall(beside: string[][]) {
  const rows = belowEachOther(beside)
  const top = rows.findIndex(isTop)
  if (top < 0) return null
  const above = rows.slice(0, top).flat().join(' ')
  // The months of a year may be below each other, each with its name above it.
  const more = rows.flatMap((r, i) =>
    i > top &&
    isTop(r) &&
    !r.some(isDate) &&
    rows[i - 1].filter((c) => c.trim()).length < 3 &&
    !isNetwork(rows[i - 1][0].trim()) &&
    (monthIn(rows[i - 1].join(' ')) || weekOf(rows[i - 1].join(' '), r.filter(isHead)))
      ? [i - 1]
      : [],
  )
  const posts: Row[] | null = more.length
    ? [0, ...more].flatMap((from, n) => {
        const own = rows.slice(from, more[n])
        const title = n ? own[0].join(' ') : above
        return (postsOf(own.slice(own.findIndex(isTop)), title) ?? []).map((p): Row => ({
          Month: title,
          ...p,
        }))
      })
    : postsOf(rows.slice(top), above)
  if (!posts) return null
  const heads = [...new Set(posts.flatMap(Object.keys))]
  const used = heads.filter((h) => posts.some((p) => p[h]))
  return { rows: [used, ...posts.map((p) => used.map((h) => p[h] ?? ''))], above: [[above]] }
}

/** "Week of January 4" over "Monday" and so on: the days of that week. */
function weekOf(title: string, heads: string[]) {
  const words = title.trim().split(/\s+/).slice(0, 12)
  const windows = words.flatMap((_, i) => [4, 3, 2, 1].map((n) => words.slice(i, i + n).join(' ')))
  const d = windows.map((w) => whenIn(w.replace(/[,:]$/, ''))?.d).find(Boolean)
  if (!d) return null
  const now = new Date().getUTCFullYear()
  const year = d.year || +(/\b20\d\d\b/.exec(title)?.[0] ?? 0)
  const orders = d.month
    ? [[d.month, d.day]]
    : [
        [d.a, d.b],
        [d.b, d.a],
      ]
  // The day of the week tells the year, and whether 1/4 is in January or in April.
  const own = orders.flatMap(([month, day]) => {
    const all = (year ? [year] : [now, now + 1, now - 1]).map((y) => Date.UTC(y, +month - 1, +day))
    return (
      all
        .filter((t) => {
          const d = new Date(t)
          // There is no February 30.
          const isReal = d.getUTCMonth() === +month - 1 && d.getUTCDate() === +day
          return isReal && d.getUTCDay() === dayOfWeek(heads[0])
        })
        .toSorted((a, b) => Math.abs(a - Date.now()) - Math.abs(b - Date.now()))[0] ?? []
    )
  })
  const [first, other] = new Set(own)
  return first === undefined || other !== undefined
    ? null
    : heads.map((name) => {
        const from = dayOfWeek(name) ?? NaN
        const n = (from - dayOfWeek(heads[0])! + 7) % 7
        return n >= 0 ? new Date(first + n * DAY).toISOString().slice(0, 10) : `${name}?`
      })
}

/** The posts of one month or week, whose first row has its days. Null when nothing says which days. */
function postsOf(rows: string[][], title = '') {
  const starts = rows[0].flatMap((c, i) => (isHead(c) ? [i] : []))
  // A day may be some columns wide.
  const wide = Math.min(...starts.slice(1).map((at, n) => at - starts[n]))
  const inDay = (r: string[], n: number) =>
    r.slice(starts[n], starts[n + 1] ?? starts[n] + wide).flatMap((c) => c.trim() || [])

  const weeks: { days: string[]; rows: string[][] }[] = []
  const names = starts.map((_, n) => inDay(rows[0], n)[0])
  const hasDays = rows.slice(1).some((r) => starts.some((_, n) => isDate(inDay(r, n)[0] ?? '')))
  const isPlan = rows.slice(1).some(([c]) => isNetwork(c.trim()) || TEXT.test(named(c)))
  const week = hasDays ? null : weekOf(title, names)
  // Which Monday may be said nowhere: then its posts have no day.
  const unsure = isPlan || hasDays ? names.map((c) => `${c}?`) : null
  let isOpen = true
  // "Platform" below each day says what the next row has.
  let next = ''
  for (const r of rows) {
    const cells = starts.map((_, n) => inDay(r, n).join('\n'))
    const said = cells.filter(Boolean)
    const label = r.slice(0, starts[0]).join(' ').trim() || next
    next = said.length > 4 && new Set(said).size === 1 && isPart(said[0]) ? said[0] : ''
    if (next) continue
    const isWords = isNetwork(label) || !said.length
    // "5" over the words in the same cell
    const tops = cells.map((c) => c.split('\n')[0])
    if (!isWords && said.every(isDate)) {
      weeks.push({ days: cells, rows: [] })
      isOpen = false
    } else if (
      !isWords &&
      said.some((c) => /^\d{1,2}\n/.test(c)) &&
      tops.every((c) => !c || dayAlone(c))
    ) {
      weeks.push({ days: tops, rows: [[label, ...cells.map((c) => c.replace(/^.*\n?/, ''))]] })
      isOpen = false
    } else if (!isWords && said.every(isDayName)) {
      // The next week begins, unless its days stand above their names.
      if (weeks.at(-1)?.rows.length) isOpen = true
    } else {
      const days = weeks.length ? unsure : (week ?? unsure)
      if (isOpen && said.length && days) {
        weeks.push({ days, rows: [] })
        isOpen = false
      }
      weeks.at(-1)?.rows.push([label, ...cells])
    }
  }
  if (!weeks.length) return null

  // The last days of the month before, and the first of the next one, are there too.
  const numbers = weeks.flatMap((w) => w.days).flatMap((d) => dayAlone(d) || [])
  const first = weeks[0].days.some((d) => dayAlone(d) === 1) ? numbers.indexOf(1) : 0
  const after = numbers.findIndex((d, i) => i > first && d < numbers[i - 1])
  const end = after < 0 ? numbers.length : after
  let n = -1
  for (const w of weeks)
    w.days = w.days.map((d) => {
      if (!dayAlone(d)) return d
      n++
      return n < first || n >= end || (first > 0 && weeks.length < 2) ? `${d}?` : d
    })

  const posts: Row[] = []
  for (const w of weeks) {
    // "Caption", "Image" and so on before the rows: together they are one post.
    const isOne = w.rows.some(([label]) => TEXT.test(named(label)))
    w.days.forEach((day, i) => {
      if (isOne) {
        // "Caption" once more: the next post of that day.
        let post: Row = {}
        const all = [post]
        let last = ''
        for (const [label, ...c] of w.rows) {
          // One cell beside some rows.
          if (!label && last) {
            post[last] = [post[last], c[i]].filter(Boolean).join('\n')
            continue
          }
          last = label
          if (label in post) all.push((post = {}))
          post[label] = c[i]
        }
        const filled = all.filter((p) => Object.values(p).some(Boolean))
        posts.push(...filled.map((p) => ({ Date: day, ...p })))
        return
      }
      // A network alone in a cell is that of the cells below it.
      let on = ''
      const own: Row[] = []
      for (const [label, ...cells] of w.rows) {
        const c = cells[i]
        if (isNetwork(label)) on = label
        if (isNetwork(c)) on = c
        else if (c && !EMPTY.test(c) && !isPart(label))
          own.push(...postsIn(c, label || on).map((p) => ({ Date: day, ...p })))
      }
      posts.push(...withPictures(own))
    })
  }
  return posts
}
