// A post's own labels ("Tips", "Launch"): only for finding and comparing posts, never sent.

import { eq, inArray, ne, type SQL, sql } from 'drizzle-orm'

import type { Actor } from '../../core/auth/provider'
import type { Instance } from '../../core/instance'
import { andList, byName } from '../../core/words'
import { labelsIn, MAX_LABELS, relabelled, sameLabel } from '../labels'
import { channels, media, posts } from '../schema'
import { slotLabel } from '../time'
import { changedKey } from './posts'

/** Every label some post or posting time has, by name. */
export function used(inst: Instance) {
  const onPosts = inst.db.all<{ name: string }>(
    sql`select distinct value as name from ${posts}, json_each(${posts.labels}) where ${ne(posts.labels, [])}`,
  )
  const times = inst.db.select({ times: channels.postingTimes }).from(channels).all()
  const all = [...onPosts.map((r) => r.name), ...times.flatMap((c) => c.times.map(slotLabel))]
  return labelsIn(all.join()).toSorted(byName)
}

/** These labels, spelled as the posts that have them already do. */
export function spelled(inst: Instance, labels: string[]) {
  if (!labels.length) return []
  const all = used(inst)
  return labels.map((l) => all.find((x) => sameLabel(x, l)) ?? l)
}

/** Posts with this label. */
export const having = (inst: Instance, label: string): SQL =>
  sql`exists (select 1 from json_each(${posts.labels}) where value = ${spelled(inst, [label])[0]})`

/** Gives posts labels, or takes them off, whatever state they are in: nothing of it is sent. */
export function change(
  inst: Instance,
  actor: Actor,
  { ids, add, remove }: { ids: string[]; add: string[]; remove: string[] },
) {
  const put = spelled(inst, add)
  const rows = inst.db
    .select({ id: posts.id, labels: posts.labels, saveKey: posts.saveKey })
    .from(posts)
    .where(inArray(posts.id, ids))
    .all()
  let done = 0
  let full = 0
  inst.db.transaction((tx) => {
    for (const { id, labels, saveKey } of rows) {
      const now = relabelled(labels, put, remove)
      if (now.length > MAX_LABELS) full++
      else if (now.join() !== labels.join()) {
        tx.update(posts)
          .set({ labels: now, saveKey: changedKey(saveKey), updatedAt: inst.now() })
          .where(eq(posts.id, id))
          .run()
        done++
      }
    }
  })
  if (done) inst.audit.add(actor, 'post.labels', saidOf(put, remove, done, 'post'))
  return { done, full }
}
const saidOf = (put: string[], off: string[], n: number, what: string) => {
  const list = (all: string[]) => andList(all.map((l) => `“${l}”`))
  const did = [
    put.length && `Put ${list(put)} on`,
    off.length && `${put.length ? 'took' : 'Took'} ${list(off)} off`,
  ]
  return `${did.filter(Boolean).join(' and ')} ${n === 1 ? `a ${what}` : `${n} ${what}s`}`
}

/** Gives files in the library labels of their own, or takes them off. */
export function changeFiles(
  inst: Instance,
  actor: Actor,
  { ids, add, remove }: { ids: string[]; add: string[]; remove: string[] },
) {
  const which = new Set(ids)
  let done = 0
  let full = 0
  const put = inst.db.transaction((tx) => {
    const rows = tx.select({ id: media.id, labels: media.labels }).from(media).all()
    const all = labelsIn(rows.flatMap((r) => r.labels).join())
    const spelt = add.map((l) => all.find((x) => sameLabel(x, l)) ?? l)
    for (const { id, labels } of rows) {
      if (!which.has(id)) continue
      const now = relabelled(labels, spelt, remove)
      if (now.length > MAX_LABELS) full++
      else if (now.join() !== labels.join()) {
        tx.update(media).set({ labels: now }).where(eq(media.id, id)).run()
        done++
      }
    }
    return spelt
  })
  if (done) inst.audit.add(actor, 'media.labels', saidOf(put, remove, done, 'file'))
  return { done, full }
}
