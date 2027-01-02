// A plan kept in a calendar (Google Calendar, Outlook, iCloud): each event is a post, at its time.
import type ICAL from 'ical.js'
import { unparse } from 'papaparse'

import { errMsg, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { oneLine } from '../../core/words'
import { fromHtml } from '../from-html'
import { tabOn } from '../plan/channels'
import { ROW } from '../plan/columns'
import { addDays, zoned } from '../time'
import { load, MAX_SAID } from './other-calendars'
import { general } from './settings'

/** An event that comes again: for so many days ahead. */
const AGAIN = 60

/** "[IG + FB] Bake sale", "Instagram: Bake sale" or "Bake sale (X)": where it goes, and the rest. */
function placeIn(title: string) {
  const [, front, first, rest = ''] =
    /^(?:\[([^\]]{1,60})\]|([^:|–—]{1,60}?) *(?:[:|–—]| - )) *(.*)$/.exec(title) ?? []
  const [, before = '', last] = /^(.*\S) *[([]([^()[\]]{1,60})[)\]]$/.exec(title) ?? []
  for (const [words, text] of [
    [title, ''],
    [front ?? first, rest],
    [last, before],
  ])
    if (words && tabOn(words)) return { on: words, text }
  return { on: '', text: title }
}

/** What Google Calendar writes as HTML, and Outlook as plain words. */
const wordsOf = (said: string) =>
  (/<(?:br|p|a|b|i|u|ul|ol|span|div)\b/i.test(said)
    ? fromHtml(
        /<(?:br|p|div)\b/i.test(said) ? said : said.replaceAll('\n', '<br>'),
        'about:blank',
      ).replace(/\\([^\p{L}\p{N}\s])/gu, '$1')
    : said
  ).trim()

export async function fromCalendar(inst: Instance, url: string) {
  if (url.startsWith(inst.url('calendar/')))
    throw new UserError('This is the calendar of your posts here: they are planned already.')
  const more = (event: ICAL.Component, again: boolean) => {
    const said = (name: string) => String(event.getFirstPropertyValue(name) ?? '')
    const { on, text } = placeIn(oneLine(said('summary')))
    const words = wordsOf(said('description'))
    return {
      again,
      row: {
        Text: words || text,
        Channel: on,
        Image: event
          .getAllProperties('attach')
          .filter((a) => /^(?:image|video)\//.test(String(a.getParameter('fmttype'))))
          .map((a) => String(a.getFirstValue()))
          .join('\n'),
        Label: event
          .getAllProperties('categories')
          .flatMap((c) => c.getValues())
          .join(', '),
        // One with only a title may be a visit to the dentist. A very long one was cut.
        Status:
          words && said('status') !== 'TENTATIVE' && said('description').length < MAX_SAID * 0.9
            ? 'Scheduled'
            : 'Draft',
      },
    }
  }
  const { name, events } = await load(inst, url, undefined, more).catch((e) => {
    throw new UserError(errMsg(e), 'BAD_REQUEST', undefined, e)
  })
  const tz = general(inst).timezone
  const today = zoned(inst.now(), tz).date
  const rows = events.flatMap(({ again, row, id, ...e }) => {
    const at = 'from' in e ? zoned(new Date(e.from), tz) : { date: e.first, time: '' }
    if (at.date < addDays(today, -1) || (again && at.date > addDays(today, AGAIN))) return []
    return [{ ...row, Date: `${at.date} ${at.time}`.trim(), [ROW]: id?.trim() }]
  })
  return { name, tabs: [{ name, csv: unparse(rows) }] }
}
