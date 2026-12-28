import { eq, inArray } from 'drizzle-orm'
import { z } from 'zod'

import type { Actor } from '../../core/auth/provider'
import { newId } from '../../core/auth/tokens'
import { UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { andList, byName } from '../../core/words'
import { channelGroups, channels as channelTable, groupChannels } from '../schema'
import * as channels from './channels'
import { oneLine } from './settings'

export type Group = { id: string; name: string; channels: string[] }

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
    }))
    .toSorted((a, b) => byName(a.name, b.name))
}

/** The group's channel ids, or a "not found" error. */
export function channelsOf(inst: Instance, id: string): string[] {
  const g = list(inst).find((x) => x.id === id)
  if (!g) throw new UserError('Group not found', 'NOT_FOUND')
  return g.channels
}

/**
 * A name as people see it: one way to write "é", one space between words, and none of the
 * characters that only hide or turn text around (zero-width spaces, direction marks). Joiners and
 * emoji tags stay: they change what shows.
 */
const clean = (n: string) =>
  oneLine(
    n
      .normalize('NFC')
      .replace(/[\u00AD\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g, ''),
  )

export const saveInput = z.object({
  id: z.string().optional(),
  // Left out on a change: kept as they are now, so a form open elsewhere never puts back an old one.
  name: z.string().transform(clean).pipe(z.string().max(40)).optional(),
  // As many as a post may go to.
  channels: z.array(z.string()).max(100, 'A group holds at most 100 channels.').optional(),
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
  inst.db.transaction((tx) => {
    if (old) {
      tx.update(channelGroups).set({ name }).where(eq(channelGroups.id, id)).run()
      tx.delete(groupChannels).where(eq(groupChannels.groupId, id)).run()
    } else tx.insert(channelGroups).values({ id, name, createdAt: inst.now() }).run()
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
    ].filter(Boolean)
    if (said.length) inst.audit.add(actor, 'group.change', said.join('. '), id)
  }
  return g
}

export function remove(inst: Instance, actor: Actor, id: string) {
  const g = list(inst).find((x) => x.id === id)
  if (!g) throw new UserError('Group not found', 'NOT_FOUND')
  inst.db.delete(channelGroups).where(eq(channelGroups.id, id)).run()
  inst.audit.add(actor, 'group.delete', `Deleted the group ${g.name}`, id)
  return { ok: true }
}

/** Deletes the groups a removed account left with no channels: such a group would pick nothing. */
export function dropEmpty(inst: Instance, actor: Actor) {
  for (const g of list(inst).filter((x) => !x.channels.length)) {
    inst.db.delete(channelGroups).where(eq(channelGroups.id, g.id)).run()
    inst.audit.add(
      actor,
      'group.delete',
      `Deleted the group ${g.name}: no accounts were left in it`,
      g.id,
    )
  }
}
