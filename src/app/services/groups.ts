import { eq, inArray } from 'drizzle-orm'
import { z } from 'zod'

import type { Actor } from '../../core/auth/provider'
import { newId } from '../../core/auth/tokens'
import { UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { andList, byName, clean } from '../../core/words'
import { channelGroups, channels as channelTable, groupChannels } from '../schema'
import * as channels from './channels'
import * as rules from './post-rules'

export type Group = {
  id: string
  name: string
  channels: string[]
  shared?: boolean
  likedGoOut?: boolean
  /** How to write for it, for AI assistants. */
  notes?: string
}

/** Every group by name, each with its channels in the order Settings › Channels lists them. */
export function list(inst: Instance): Group[] {
  const order = new Map(channels.all(inst).map((c, i) => [c.id, i]))
  const members = Map.groupBy(inst.db.select().from(groupChannels).all(), (m) => m.groupId)
  return inst.db
    .select()
    .from(channelGroups)
    .all()
    .map((g) => ({
      id: g.id,
      name: g.name,
      channels: (members.get(g.id) ?? [])
        .map((m) => m.channelId)
        .toSorted((a, b) => order.get(a)! - order.get(b)!),
      ...(g.notes && { notes: g.notes }),
      ...(g.sharedAt && { shared: true, likedGoOut: g.likedGoOut }),
    }))
    .toSorted((a, b) => byName(a.name, b.name))
}

/** The group's channel ids, or a "not found" error. */
export function channelsOf(inst: Instance, id: string): string[] {
  const g = list(inst).find((x) => x.id === id)
  if (!g) throw new UserError('Group not found', 'NOT_FOUND')
  return g.channels
}

export const saveInput = z.object({
  id: z.string().optional(),
  // Left out on a change: kept as they are now, so a form open elsewhere never puts back an old one.
  name: z.string().transform(clean).pipe(z.string().max(40)).optional(),
  // As many as a post may go to.
  channels: z.array(z.string()).max(100, 'A group holds at most 100 channels.').optional(),
  notes: rules.words.trim().max(2000).optional(),
})

const names = (inst: Instance, ids: string[]) => andList(channels.namesOf(inst, ids))

/** Creates a group, or renames it and sets its channels. */
export function save(inst: Instance, actor: Actor, input: z.infer<typeof saveInput>): Group {
  const all = list(inst)
  const old = input.id ? all.find((g) => g.id === input.id) : undefined
  if (input.id && !old) throw new UserError('Group not found', 'NOT_FOUND')
  const name = input.name ?? old?.name ?? ''
  // Two names that look the same are the same, whatever the case.
  const seen = (n: string) => clean(n).toLowerCase()
  if (!seen(name)) throw new UserError('Give the group a name.')
  if (all.some((g) => g.id !== input.id && seen(g.name) === seen(name)))
    throw new UserError(`There is already a group called ${name}.`, 'CONFLICT')
  const ids = [...new Set(input.channels ?? old?.channels ?? [])]
  if (!ids.length) throw new UserError('Pick at least one channel.')
  const known = new Set(
    inst.db
      .select({ id: channelTable.id })
      .from(channelTable)
      .where(inArray(channelTable.id, ids))
      .all()
      .map((c) => c.id),
  )
  const unknown = ids.find((id) => !known.has(id))
  if (unknown) throw new UserError(`No channel called ${unknown}.`, 'NOT_FOUND')

  const id = old?.id ?? newId()
  const notes = input.notes ?? old?.notes ?? ''
  inst.db.transaction((tx) => {
    if (old) {
      tx.update(channelGroups).set({ name, notes }).where(eq(channelGroups.id, id)).run()
      tx.delete(groupChannels).where(eq(groupChannels.groupId, id)).run()
    } else tx.insert(channelGroups).values({ id, name, notes, createdAt: inst.now() }).run()
    tx.insert(groupChannels)
      .values(ids.map((channelId) => ({ groupId: id, channelId })))
      .run()
  })
  const g = list(inst).find((x) => x.id === id)!
  if (!old)
    inst.audit.add(actor, 'group.add', `Made the group ${name}: ${names(inst, g.channels)}`, id)
  else {
    const said = [
      old.name !== name && `Renamed the group ${old.name} to ${name}`,
      old.channels.join() !== g.channels.join() &&
        `Set the group ${name} to ${names(inst, g.channels)}`,
      (old.notes ?? '') !== notes && `Changed how to write for the group ${name}`,
    ].filter(Boolean)
    if (said.length) inst.audit.add(actor, 'group.change', said.join('. '), id)
  }
  return g
}

/** The setting with the groups whose numbers have a link (share-report.ts). */
export const REPORTS = 'sharedReports'
/** Its links go with it, so none opens again when a backup brings the group back. */
function drop(inst: Instance, id: string) {
  inst.db.delete(channelGroups).where(eq(channelGroups.id, id)).run()
  inst.settings.delete(`link:g-${id}`)
  const { [id]: was, ...others } = inst.settings.get<Record<string, unknown>>(REPORTS, {})
  if (was) inst.settings.set(REPORTS, others)
}

export function remove(inst: Instance, actor: Actor, id: string) {
  const g = list(inst).find((x) => x.id === id)
  if (!g) throw new UserError('Group not found', 'NOT_FOUND')
  drop(inst, id)
  inst.audit.add(actor, 'group.delete', `Deleted the group ${g.name}`, id)
  return { ok: true }
}

/** Deletes the groups a removed account left with no channels: such a group would pick nothing. */
export function dropEmpty(inst: Instance, actor: Actor) {
  for (const g of list(inst).filter((x) => !x.channels.length)) {
    drop(inst, g.id)
    inst.audit.add(
      actor,
      'group.delete',
      `Deleted the group ${g.name}: no accounts were left in it`,
      g.id,
    )
  }
}
