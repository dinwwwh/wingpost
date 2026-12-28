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
const TIME = /(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{3})/
const TIMES = new RegExp(`${TIME.source}\\s+-->\\s+${TIME.source}`)

/**
 * Subtitles as SRT, made from an SRT or WebVTT file: each line with its times. What only one of the
 * two has (notes, styles, places on the screen, who speaks) is left out.
 */
export function asSrt(text: string) {
  if (text.includes('\uFFFD') || text.includes('\0'))
    throw new UserError(
      'These subtitles cannot be read. Save the file as UTF-8, then add it again.',
    )
  const time = ([h = '0', m, s, ms]: string[]) =>
    `${h.padStart(2, '0')}:${m.padStart(2, '0')}:${s},${ms}`
  const cues = text
    .replace(/\r\n?/g, '\n')
    .split(/\n[ \t]*\n/)
    .flatMap((block) => {
      const lines = block.split('\n')
      const at = lines.findIndex((l) => TIMES.test(l))
      const words = lines
        .slice(at + 1)
        .map((l) => l.replace(/<(?!\/?[biu]>)[^>]*>|\{\\[^}]*\}/g, '').trim())
        .filter(Boolean)
      if (at < 0 || !words.length) return []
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
    const t = TIMES.exec(cue)!
    const [start, end] = [t.slice(1, 5), t.slice(5, 9)].map(
      ([h, m, s, ms]) => Number(h) * 3600 + Number(m) * 60 + Number(s) + Number(ms) / 1000,
    )
    if (end <= from || start >= to) return []
    const at = (x: number) =>
      new Date(Math.round((Math.min(Math.max(x, from), to) - from) * 1000)).toISOString()
    const time = (x: number) => at(x).slice(11, 23).replace('.', ',')
    return `${time(start)} --> ${time(end)}\n${cue.slice(cue.indexOf('\n', t.index) + 1).trim()}`
  })
  return cues.map((c, i) => `${i + 1}\n${c}\n`).join('\n') || null
}

/** The same as WebVTT, which browsers and Bluesky read. */
export const asVtt = (srt: string) =>
  `WEBVTT\n\n${srt.replace(/^(\d+:\d\d:\d\d),(\d{3} --> \d+:\d\d:\d\d),/gm, '$1.$2.')}`
