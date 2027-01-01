import { UserError } from '../core/errors'
import { languageOf } from './platforms/language'

/** The languages subtitles can be in (ISO 639-1). */
export const LANGUAGES =
  'ar bg bn ca cs da de el en es et fa fi fr he hi hr hu id it ja ko lt lv mr ms nb nl pl pt ro ru sk sl sr sv ta te th tr uk ur vi zh'.split(
    ' ',
  )
export const languageName = (lang: string) =>
  new Intl.DisplayNames('en', { type: 'language' }).of(lang) ?? lang

/** The language a subtitle file is in: as its name says (film.es.srt), or its letters. */
export function languageIn(name: string, text: string) {
  const said = /[._-]([a-z]{2})(?:[_-]\w{2,4})?\.\w+$/i.exec(name)?.[1].toLowerCase()
  return said && LANGUAGES.includes(said) ? said : languageOf(text)
}

/** As much as Facebook takes; X takes 1 MB. */
const MAX = 200_000
/** 00:00:01,500. Some leave out the hours, or the parts of a second. */
const TIME = /(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:[.,:](\d{1,3}))?/
/** YouTube's .sbv has a comma for the arrow, with no spaces: "10:30, 11:30" are spoken words. */
const TIMES = new RegExp(`^\\s*${TIME.source}(?:\\s*-->\\s*|,)${TIME.source}(?:\\s.*)?$`)
const SIGNS: Record<string, string> = {
  'amp': '&',
  'lt': '<',
  'gt': '>',
  'nbsp': ' ',
  'quot': '"',
  '#39': "'",
}

/**
 * Subtitles as SRT, made from an SRT, WebVTT or SBV file: each line with its times. What only some of
 * them have (notes, styles, places on the screen, who speaks) is left out.
 */
export function asSrt(text: string) {
  if (text.includes('\uFFFD') || text.includes('\0'))
    throw new UserError(
      'These subtitles cannot be read. Save the file as UTF-8, then add it again.',
    )
  const time = ([h = '0', m, s, ms = '0']: string[]) =>
    `${[h, m, s].map((x) => x.padStart(2, '0')).join(':')},${ms.padEnd(3, '0')}`
  const lines = text.split(/\r\n?|\n/).map((l) => l.trim())
  const starts = lines.flatMap((l, i) => (TIMES.test(l) ? [i] : []))
  // What YouTube heard, as download tools save it: each line stays on while the next one is said.
  const rolling = /<[\d:.]+><c>/.test(text)
  let above: string | undefined
  const cues = starts.flatMap((at, n) => {
    const next = starts[n + 1] ?? lines.length
    // Its number or name stands right above the next one's times.
    const named = next < lines.length && (/^\d+$/.test(lines[next - 1]) || !lines[next - 2])
    const words = lines
      .slice(at + 1, named ? Math.max(next - 1, at + 1) : next)
      .join('\n')
      // Some have an empty line between the words. A note goes up to one.
      .replace(/\n\n(NOTE|STYLE|REGION)(?=\s)(.|\n(?!\n))*/g, '')
      .replace(/<(?!\/?[biu]>)(?:[\d:.]{5,}|\/?[a-z][^<>\n]*)>|\{\\[^}]*\}/gi, '')
      .replace(/<\/?[BIU]>/g, (tag) => tag.toLowerCase())
      .replace(/&(amp|lt|gt|nbsp|quot|#39);/g, (_, sign: string) => SIGNS[sign])
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
    if (rolling && words[0] === above) words.shift()
    if (!words.length) return []
    above = words.at(-1)
    const t = TIMES.exec(lines[at])!
    return `${time(t.slice(1, 5))} --> ${time(t.slice(5, 9))}\n${words.join('\n')}`
  })
  if (!cues.length)
    throw new UserError('There are no subtitles in this file. Pick an .srt or .vtt file.')
  const srt = cues.map((c, i) => `${i + 1}\n${c}\n`).join('\n')
  if (new Blob([srt]).size > MAX) throw new UserError('These subtitles are longer than 200 KB.')
  return srt
}

/** The subtitles of a part of a video, in seconds: null when nothing is said there. */
export function cutSrt(srt: string, from: number, to: number) {
  const cues = srt.split('\n\n').flatMap((cue) => {
    const [, times, ...words] = cue.trim().split('\n')
    const t = TIMES.exec(times)!
    const [start, end] = [t.slice(1, 5), t.slice(5, 9)].map(
      ([h, m, s, ms]) => Number(h) * 3600 + Number(m) * 60 + Number(s) + Number(ms) / 1000,
    )
    if (end <= from || start >= to) return []
    const at = (x: number) =>
      new Date(Math.round((Math.min(Math.max(x, from), to) - from) * 1000)).toISOString()
    const time = (x: number) => at(x).slice(11, 23).replace('.', ',')
    return `${time(start)} --> ${time(end)}\n${words.join('\n')}`
  })
  return cues.map((c, i) => `${i + 1}\n${c}\n`).join('\n') || null
}

/** The same as WebVTT, which browsers and Bluesky read. There "<3" would be a tag. */
export const asVtt = (srt: string) =>
  `WEBVTT\n\n${srt
    .replaceAll('&', '&amp;')
    .replace(/<(?!\/?[biu]>)/g, '&lt;')
    .replace(/^(\d+:\d\d:\d\d),(\d{3} --> \d+:\d\d:\d\d),/gm, '$1.$2.')}`
