import { BRAND } from '../../brand'
import type { Actor } from '../../core/auth/provider'
import type { Instance } from '../../core/instance'
import { shift } from '../../core/time'
import { unquoted } from '../quotes'
import { snip } from './audit'
import * as channels from './channels'
import { isSignature, signature } from './media'
import * as postList from './post-list'
import { general } from './settings'

// A link to the posts as a calendar (iCalendar, RFC 5545), for Apple Calendar, Google Calendar and
// Outlook. Whoever has it can read the posts, so it is shown once, like a token.

const DAY = 86400_000
const KEY = 'calendarLink'
const words = (since: number) => `calendar|${since}`

/** Since when there is a link. The link itself is not shown again. */
export const linked = (inst: Instance) => {
  const since = inst.settings.get(KEY, 0)
  return { since: since ? new Date(since) : null }
}

/** A new link. The one before stops working. */
export function make(inst: Instance, actor: Actor) {
  const { since: was } = linked(inst)
  // Always another one, also twice in the same moment.
  const since = Math.max(+inst.now(), +(was ?? 0) + 1)
  inst.settings.set(KEY, since)
  const said = was
    ? 'Made a new calendar link. The old one stopped working'
    : 'Made a calendar link'
  inst.audit.add(actor, 'settings.calendar', said)
  return { link: inst.url(`calendar/${signature(inst, words(since))}.ics`) }
}

export function off(inst: Instance, actor: Actor) {
  if (!linked(inst).since) return { ok: true }
  inst.settings.delete(KEY)
  inst.audit.add(actor, 'settings.calendar', 'Turned the calendar link off')
  return { ok: true }
}

const NOTE: Partial<Record<postList.PostDTO['status'], string>> = {
  draft: 'Draft: ',
  failed: 'Failed: ',
}

/** The posts of the last month and the next half year, or null for a link that does not work. */
export function calendar(inst: Instance, sig: string): string | null {
  const since = inst.settings.get(KEY, 0)
  if (!since || !isSignature(inst, words(since), sig)) return null
  const range = { from: shift(inst.now(), -30 * DAY), to: shift(inst.now(), 180 * DAY) }
  const event = (p: postList.PostDTO, again = false) => {
    const at = p.publishedAt ?? p.scheduledAt
    if (!at || p.status === 'deleting') return []
    return [
      'BEGIN:VEVENT',
      `UID:${p.id}${again ? `-${+at}` : ''}@${BRAND.bin}`,
      `DTSTAMP:${stamp(p.updatedAt)}`,
      `DTSTART:${stamp(at)}`,
      'DURATION:PT15M',
      // It takes none of the person's own time.
      'TRANSP:TRANSPARENT',
      `SUMMARY:${plain((NOTE[p.status] ?? '') + snip(p.text))}`,
      `DESCRIPTION:${plain(`${channels.namesOf(inst, p.channels).join(', ')}\n\n${unquoted(p.text)}`)}`,
      `URL:${inst.url(`?post=${p.id}`)}`,
      'END:VEVENT',
    ]
  }
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    `PRODID:-//${BRAND.name}//EN`,
    `X-WR-CALNAME:${plain(general(inst).workspaceName)}`,
    'REFRESH-INTERVAL;VALUE=DURATION:PT1H',
    'X-PUBLISHED-TTL:PT1H',
    ...postList.list(inst, range).flatMap((p) => event(p)),
    ...postList.repeats(inst, range).flatMap((p) => event(p, true)),
    'END:VCALENDAR',
    '',
  ]
    .map(fold)
    .join('\r\n')
}

/** 20261227T090000Z */
const stamp = (d: Date) => d.toISOString().replace(/[-:]|\.\d+/g, '')

const plain = (text: string) =>
  text
    .replace(/[\\;,]/g, '\\$&')
    .replace(/\r?\n/g, '\\n')
    .replace(/[^\P{Cc}\t]/gu, '')

/** A line takes at most 75 bytes: a longer one goes on in the next, after a space. */
function fold(line: string) {
  let out = ''
  let size = 0
  for (const c of line) {
    const n = Buffer.byteLength(c)
    if (size + n > 75) {
      out += '\r\n '
      size = 1
    }
    out += c
    size += n
  }
  return out
}
