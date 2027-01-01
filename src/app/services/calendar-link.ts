import { BRAND } from '../../brand'
import type { Actor } from '../../core/auth/provider'
import type { Instance } from '../../core/instance'
import { shift } from '../../core/time'
import { snip, wordsOf } from './audit'
import * as channels from './channels'
import { isSignature, signature } from './media'
import * as postList from './post-list'
import { general } from './settings'
import { behindPlan } from './share'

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

/**
 * The posts of the last month and the next half year, or null for a link that does not work. With
 * the key of a plan that is shared: what its page shows.
 */
export function calendar(inst: Instance, key: string): string | null {
  if (key.includes('.')) return ofPlan(inst, key)
  const since = inst.settings.get(KEY, 0)
  if (!since || !isSignature(inst, words(since), key)) return null
  const range = { from: shift(inst.now(), -30 * DAY), to: shift(inst.now(), 180 * DAY) }
  const event = (p: postList.PostDTO, again = false) => {
    const at = p.publishedAt ?? p.scheduledAt
    if (!at || p.status === 'deleting') return []
    return entry({
      id: again ? `${p.id}-${+at}` : p.id,
      at,
      changed: p.updatedAt,
      note: NOTE[p.status],
      words: wordsOf(inst, p),
      on: channels.namesOf(inst, p.channels),
      link: inst.url(`?post=${p.id}`),
    })
  }
  return file(general(inst).workspaceName, [
    ...postList.list(inst, range).flatMap((p) => event(p)),
    ...postList.repeats(inst, range).flatMap((p) => event(p, true)),
  ])
}

/** Only the channels of the group, and their words. */
function ofPlan(inst: Instance, key: string) {
  const plan = behindPlan(inst, key)
  return (
    plan &&
    file(
      plan.name,
      plan.list.flatMap((p) => {
        const on = p.channels.filter((id) => plan.on.includes(id))
        // What is written for a story may be a note.
        const said = p.story && !p.storyText ? 'Story' : (p.overrides[on[0]] ?? p.text)
        return entry({
          id: p.id,
          at: p.scheduledAt!,
          changed: p.updatedAt,
          note: NOTE[p.status],
          words: said.trim() || 'A post',
          on: channels.namesOf(inst, on),
          link: inst.url(`p/${key}`),
        })
      }),
    )
  )
}

type Entry = {
  id: string
  at: Date
  changed: Date
  note?: string
  words: string
  on: string[]
  link: string
}
const entry = ({ id, at, changed, note = '', words, on, link }: Entry) => [
  'BEGIN:VEVENT',
  `UID:${id}@${BRAND.bin}`,
  `DTSTAMP:${stamp(changed)}`,
  `DTSTART:${stamp(at)}`,
  'DURATION:PT15M',
  // It takes none of the person's own time.
  'TRANSP:TRANSPARENT',
  `SUMMARY:${plain(note + snip(words))}`,
  `DESCRIPTION:${plain(`${on.join(', ')}\n\n${words}`)}`,
  `URL:${link}`,
  'END:VEVENT',
]

const file = (name: string, entries: string[]) =>
  [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    `PRODID:-//${BRAND.name}//EN`,
    `X-WR-CALNAME:${plain(name)}`,
    'REFRESH-INTERVAL;VALUE=DURATION:PT1H',
    'X-PUBLISHED-TTL:PT1H',
    ...entries,
    'END:VCALENDAR',
    '',
  ]
    .map(fold)
    .join('\r\n')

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
