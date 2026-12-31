import { z } from 'zod'

import type { Actor } from '../../core/auth/provider'
import { newId } from '../../core/auth/tokens'
import { UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { clean } from '../../core/words'
import { addDays, dateText, isDate, zoned } from '../time'
import { tz } from './settings'

// Notes of one's own on the days of the Calendar: a sale, a photo shoot, someone's holiday. They
// show where the events of other calendars do.

const KEY = 'dayNotes'
const MAX = 300

/** On one day, or from the first to the last. */
type DayNote = { id: string; title: string; first: string; last: string }

/** Soonest first. */
export const list = (inst: Instance) => inst.settings.get<DayNote[]>(KEY, [])

export const noteInput = z
  .object({
    title: z.string().transform(clean).pipe(z.string().min(1, 'Write the note first.').max(100)),
    first: z.string().refine(isDate, 'Pick the day.'),
    last: z.string().refine(isDate, 'Pick the last day.').nullish(),
  })
  .refine((n) => !n.last || n.last >= n.first, 'The last day is before the first.')

export function add(
  inst: Instance,
  actor: Actor,
  { title, first, last }: z.infer<typeof noteInput>,
) {
  // Those over for a year make room.
  const old = addDays(zoned(inst.now(), tz(inst)).date, -366)
  const now = list(inst).filter((n) => n.last >= old)
  if (now.length >= MAX)
    throw new UserError(`You can have ${MAX} notes at most. Remove some first.`)
  const note = { id: newId(), title, first, last: last || first }
  inst.settings.set(
    KEY,
    [...now, note].toSorted((a, b) => (a.first < b.first ? -1 : 1)),
  )
  inst.audit.add(
    actor,
    'settings.calendar',
    `Added the note “${title}” to ${dateText(first, note.last)}`,
  )
  return note
}

export function remove(inst: Instance, actor: Actor, id: string) {
  const note = list(inst).find((n) => n.id === id)
  if (!note) return { ok: true }
  inst.settings.set(
    KEY,
    list(inst).filter((n) => n.id !== id),
  )
  inst.audit.add(
    actor,
    'settings.calendar',
    `Removed the note “${note.title}” from ${dateText(note.first, note.last)}`,
  )
  return { ok: true }
}
