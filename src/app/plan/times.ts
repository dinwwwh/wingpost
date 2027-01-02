// Days and times as people write them in a plan: "Thu 3/4", "4. März", "2.30pm", "14 Uhr", "noon".

/** What stands for a time zone behind one. */
const ZONE = '(?:utc|gmt)(?:[+-]\\d\\d?(?::?\\d\\d)?)?|[ecmp][sd]?t|ces?t|bst|ist|ae[sd]t'
const AREA = new RegExp(`(?<!\\p{L})(${ZONE})(?![\\p{L}\\d])`, 'u')
const ONE = `(\\d{1,2})(:\\d\\d)?(?::\\d\\d)?\\s*([ap]m)?(?:\\s*\\(?(${ZONE})\\b\\)?)?`
/** One time, or from one to another. */
const TIMES = new RegExp(
  `(?<!\\d)${ONE}(?:\\s*(?:[-–—/&]|to|until|bis|or|and)\\s*${ONE})?(?!\\d)`,
  'g',
)
/** The halves of a day in other languages: "8 giờ tối", "2:00 CH", "8 Uhr abends", "8 de la noche". */
const LATE =
  'chiều|tối|ch|abends?|nachmittags?|soir|après-midi|tarde|noche|noite|sera|pomeriggio|avonds?|middags?|вечера|дня|wieczorem|akşam|malam|sore|下午|晚上|午後|오후'
const EARLY =
  'sáng|sa|morgens?|vormittags?|matin|mañana|manhã|mattin[ao]|ochtends?|утра|rano|sabah|pagi|上午|午前|오전'
const IS_LATE = new RegExp(`afternoon|evening|(?<!\\p{L})(?:${LATE})(?!\\p{L})`, 'u')
/** "8 de la noche" has no minutes, and is a time for its "noche". */
const HOUR_OF = new RegExp(
  `(?<![\\d:./-])(\\d{1,2})(?=\\s*(?:(?:de|in) (?:la|de) |d[aiu]l? |'s )?(?:${LATE}|${EARLY})(?!\\p{L}))`,
  'u',
)
const PARTS: [RegExp, string][] = [
  [/afternoon|chiều|nachmittag|après-midi|tarde|pomeriggio/, '15:00'],
  [/midnight/, '0:00'],
  [/noon|midday|lunch|trưa/, '12:00'],
  [/morning|sáng|morgens|vormittag|matin|mañana|manhã|mattina|ochtend/, '9:00'],
  [/evening|tối|abend|soir|noche|noite|(?<!\p{L})sera(?!\p{L})|avond/u, '19:00'],
  [/night/, '21:00'],
]
/** What makes it another time than the one named, or none yet: "not before 5pm", "8 PM TBC". */
const DOUBT =
  /\?|\b(tb[acd]|not?|before|after|past|quarter|half|later|earlier|maybe|if|unless|min(ute)?s?|pending|confirm\w*)\b/
/** Words that only tell a time. */
const ONLY = new RegExp(
  `^(?:[ap]m|at|um|kl|à|às|a|las|alle|ore|om|lúc|pukul|from|to|until|bis|or|and|sharp|noon|midday|midnight|morning|afternoon|evening|night|trưa|de|la|da|di|du|${LATE}|${EARLY}|utc|gmt|${ZONE})$`,
)

/**
 * The time `words` begin with, as "14:30" or "9am est". `sure`: they are in a column for times, so there
 * may be more words around it, and "9" or "1430" is one too.
 */
export function saidTime(words: string, sure: boolean): string | null {
  if (words.length > 100) return null
  let s = words
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/分|분/g, ' ')
    .replace(/\bmes?z\b/, 'cet')
    // "8 Uhr am Abend"
    .replace(/\bam (?=abend|nachmittag|morgen|vormittag)/, '')
    .replace(/\b([ap])\s?\.?\s?m\b\.?|(?<=\d)\s?([ap])\s?\.?\s?m\b\.?/g, (_, a, b) => `${a ?? b}m`)
  if (sure)
    s = s
      .replace(/(?<![\d:.])([01]\d|2[0-3])([0-5]\d)(?![\d:.])/, '$1:$2')
      .replace(
        /^\s*(?:(?:kl\.?|ore|alle|um|at|à|às|a las|om|lúc|pukul|в|o) ?)?(\d{1,2})\s*$/u,
        '$1:00',
      )
      .replace(/(\d)g(?=[0-5]\d(?!\d))/, '$1:')
  s = s
    .replace(
      /(\d)\s*(?:uhr|uur|hrs?|giờ|h|時|时|点|點|시)(?!\p{L})(?:\s*(\d\d)(?!\d))?/gu,
      (_, h: string, m = '00') => `${h}:${m}`,
    )
    .replace(/(\d)\s*[:.]\s*(\d\d)(?!\d)/g, '$1:$2')
    .replace(HOUR_OF, '$1:00')
    .replace(/12(:00)?\s*(?:midnight|de la noche|đêm)/, '0:00')
    // Vietnamese for AM
    .replace(/12(:\d\d)\s*sa(?!\p{L})/u, '0$1')
    .replace(/(\d)(?:\s*(?:noon|midday))/, '$1:00')
  if (DOUBT.test(s)) return null
  if (!sure && (/^\s*[-–—]/.test(s) || !(s.match(/\p{L}+/gu) ?? []).every((w) => ONLY.test(w))))
    return null
  for (const [, h, m, a, zone, h2, m2, a2, zone2] of s.matchAll(TIMES)) {
    if (!(m || a || (h2 && (m2 || a2)))) continue
    let half = a ?? ''
    // "9-10 AM" is from 9 AM, and "11-1 PM" from 11 AM.
    if (!half && a2 && +h <= 12) half = +h % 12 > +h2 % 12 ? (a2 === 'pm' ? 'am' : 'pm') : a2
    // "3:00 chiều" is in the afternoon.
    if (!half && +h < 12 && IS_LATE.test(s)) half = 'pm'
    return `${h}${m ?? (half ? '' : ':00')}${half} ${zone ?? zone2 ?? ''}`.trim()
  }
  const part = /\d/.test(s.replace(AREA, ''))
    ? undefined
    : PARTS.find(([name]) => name.test(s))?.[1]
  return part ? `${part} ${AREA.exec(s)?.[1] ?? ''}`.trim() : null
}

const MONTHS =
  'january february march april may june july august september october november december'.split(' ')
/** The months and weekdays by their names, in the languages that most plans are in. */
let names: { months: Map<string, number>; weekdays: Map<string, number> } | undefined
function named() {
  if (names) return names
  names = { months: new Map(), weekdays: new Map() }
  // All of these are in LANGUAGES, or the program would end.
  const all = 'en de fr es it pt nl id pl sv da tr ru uk ja ko zh'.split(' ')
  for (const lang of all)
    for (const as of ['long', 'short'] as const) {
      const form = new Intl.DateTimeFormat(lang, {
        weekday: as,
        day: 'numeric',
        month: as,
        timeZone: 'UTC',
      })
      // The first days of these months fall on every day of the week.
      for (let m = 0; m < 12; m++)
        for (const { type, value } of form.formatToParts(Date.UTC(2027, m, 1))) {
          const name = value.toLowerCase().replace('.', '')
          if (type === 'month') names.months.set(name, m + 1)
          if (type === 'weekday')
            names.weekdays.set(name, new Date(Date.UTC(2027, m, 1)).getUTCDay())
        }
    }
  for (const [name, n] of names.weekdays) {
    // "Quarta" for "quarta-feira"
    const short = name.replace('-feira', '')
    if (!names.weekdays.has(short)) names.weekdays.set(short, n)
  }
  return names
}
const plain = (word: string) => word.normalize('NFC').toLowerCase()
/** The number of a month, or 0. */
function monthOf(word: string) {
  const name = plain(word).replace(/^sept$/, 'sep')
  return MONTHS.findIndex((m) => m.startsWith(name)) + 1 || (named().months.get(name) ?? 0)
}

const WEEKDAY = '(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?'
const isWeekday = (word: string) =>
  new RegExp(`^${WEEKDAY}$`, 'i').test(word) || named().weekdays.has(plain(word))
const BEFORE = /^(\p{L}{2,13}(?:-feira)?)[.,]?\s+(?:den\s+)?(?=[\p{L}\d])/u
/** Behind a day: "Thu", "(Thu)", "(T5)" or "(木)". */
const BEHIND =
  /^(\d+-\d+-\d+|\d+[/.]\d+(?:[/.]\d+)?)[,\s]*(?:\(([\p{L}\d]{1,12})\)|(\p{L}{3,13})(?!\p{L})\.?)/u
/** A cell that is a day of the week and no more: "Mon", "Thứ 2", "lunes". */
export const isDayName = (cell: string) =>
  /^(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?$/i.test(cell) ||
  isWeekday(cell.replace(/\.$/, '')) ||
  isShortDay(cell) ||
  /^(?:thứ \S+|chủ nhật)$/iu.test(cell)
/** Which day of the week a cell names, Sunday being 0: "Mon", "Thứ 2" or "lunes". */
export function dayOfWeek(cell: string) {
  const c = plain(cell.trim().replace(/\.$/, ''))
  const [, n] = /^(?:t|thứ )([2-7])$/.exec(c) ?? []
  const at = Math.max('日月火水木金土'.indexOf(c), '日一二三四五六'.indexOf(c))
  const short = /^(cn|chủ nhật)$/.test(c) ? 0 : at < 0 || !c ? undefined : at
  const english = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].indexOf(c.slice(0, 3))
  return n ? +n - 1 : (named().weekdays.get(c) ?? (isWeekday(c) && english >= 0 ? english : short))
}
const isShortDay = (word: string) => /^(t[2-7]|cn|[日月火水木金土一二三四五六])$/i.test(word)
/** "Jan 5, 2027", "5th of January" or "5-Jan-27", at the start of a cell. */
const WORDS =
  /^(?:(\d{1,2})(?:st|nd|rd|th|\.)?(?:\s+(?:of|de)\s+|[-\s]+)(\p{L}{3,12})\.?|(\p{L}{3,12})[.,]?[-\s]+(\d{1,2})(?:st|nd|rd|th)?)(?![\p{L}\d])(?:[-,\s]+(?:de\s+)?(\d{4})(?!\d)|-(\d\d)(?!\d))?(?![-/.:\d])/iu

/** A cell with the day it begins with as 2027-1-5, or 0000-1-5 when it does not say the year. */
export const plainDay = (cell: string) =>
  cell
    // "le 18 janvier", "am 18. Januar"
    .replace(/^(?:le|el|am|den|il|op|on)\s+(?=\d)/i, '')
    // "T2 (18/1)"
    .replace(
      /^(\p{L}[\p{L}\d .-]{1,14}?)[ :]*\(([^()]*\d[^()]*)\)$/u,
      (all, name: string, day: string) => (isDayName(name) ? day : all),
    )
    .replace(
      /^(?:(?:thứ (?:\p{L}+|[2-7])|t[2-7]|chủ nhật|cn)(?:,\s*|\s+))?(?:ngày\s+)?(?=\d)/iu,
      '',
    )
    // Jira's "13/Jan/27 12:00 AM", where the hour says nothing.
    .replace(/^(\d{1,2})\/(\p{L}{3,9})\/(\d{2,4})(?: 12:00 AM$)?/iu, '$1-$2-$3')
    .replace(BEFORE, (all, word: string) => (!monthOf(word) && isWeekday(word) ? '' : all))
    // "18.01." has its day first.
    .replace(/^(\d{1,2})\.(0?[1-9]|1[0-2])\.(?![\d.])/, '0000-$2-$1')
    .replace(WORDS, (all, d1, m1, m2, d2, year, yy) => {
      const month = monthOf(m1 ?? m2)
      return month ? `${year ?? (yy ? `20${yy}` : '0000')}-${month}-${d1 ?? d2}` : all
    })
    // "4 tháng 3, 2027", "3月4日"
    .replace(
      /^(\d{1,2}) (?:tháng|thg) (\d{1,2})(?:,? (?:năm )?(\d{4}))?/i,
      (_, d, m, y = '0000') => `${y}-${m}-${d}`,
    )
    .replace(
      /^(?:(\d{4})[年년]\s?)?(\d{1,2})[月월]\s?(\d{1,2})[日일](?:\s*(?:\p{L}曜日|星期\p{L}|周\p{L}|\p{L}요일))?/u,
      (_, y = '0000', m, d) => `${y}-${m}-${d}`,
    )
    .replace(BEHIND, (all, day: string, aside = '', word = '') =>
      isWeekday(aside || word) || isShortDay(aside) ? day : all,
    )

/** The one month that words name, as "0000-1" or "2027-1": "January 2027", "Kế hoạch tháng 1/2027", "01/2027". */
export function monthIn(words: string) {
  const s = words.normalize('NFC').slice(0, 300)
  const by = [
    ...Array.from(s.matchAll(/(?<!\p{L})\p{L}{3,12}(?!\p{L})/gu), ({ 0: w, index }) => {
      // "Out" is October in Portuguese, and "may" a word: short ones need a year, or to be alone.
      const isSure =
        w.length > 3 ||
        /^\P{L}{1,3}20\d\d/u.test(s.slice(index + 3)) ||
        !/\p{L}/u.test(s.replace(w, '')) ||
        (w !== w.toLowerCase() && MONTHS.some((m) => m.startsWith(w.toLowerCase())))
      return isSure ? monthOf(w) : 0
    }),
    ...Array.from(
      s.matchAll(
        /(?<!\p{L})(?:tháng|thg|t) ?(\d{1,2})(?!\d)|(?<![\d/.-])(\d{1,2})[/.-]20\d\d(?!\d)|(?<!\d)20\d\d-(\d{1,2})(?![\d-])|(\d{1,2})[月월]/giu,
      ),
      ([, a, b, c, d]) => +(a ?? b ?? c ?? d),
    ),
  ]
  const [month, more] = new Set(by.filter((m) => m > 0 && m < 13))
  return month && !more ? `${/(?<!\d)20\d\d(?!\d)/.exec(s)?.[0] ?? '0000'}-${month}` : null
}
/** "5", "5th", "Mon 5" or "T2, 5": the day of a month that is said elsewhere. 0 when it is none. */
export function dayAlone(cell: string) {
  const c = cell.trim()
  const [, name, day] =
    /^(?:(\D{1,12}?)[,.]?\s*|(?:thứ [2-7]|t[2-7])[,.]?\s+)?(\d{1,2})(?:st|nd|rd|th|\.)?$/iu.exec(
      c,
    ) ?? []
  return (!name || isDayName(name.trim())) && +day < 32 ? +day : 0
}
