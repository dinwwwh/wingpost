// The row of a plan and its post: which post a changed row had, and what of it someone changed here.
import type { SheetPost } from '../plan/read'
import { asSaved } from './many-posts'
import type { PostDTO } from './post-list'

/** What a row and its post may both say. */
export const PARTS = [
  'text',
  'thread',
  'firstComment',
  'labels',
  'channels',
  'media',
  'story',
  'note',
  'scheduledAt',
  'status',
  'overrides',
] as const
export type Part = (typeof PARTS)[number]
export type Made = {
  /** When it was last saved by its row. */
  at: number
  /** Something of it was changed here before that. */
  own?: boolean
  said: Said
  parts: Record<Part, string>
}
type Said = Record<'row' | 'text' | 'where' | 'time' | 'files', string>

export const hash = (x: unknown) =>
  Bun.hash(
    // Notion and Airtable make new links of their files each time.
    JSON.stringify(x ?? null).replace(
      /\?X-Amz-[^"\\\s]+|https:\/\/\w+\.airtableusercontent\.com\/[^"\\\s#]+/g,
      '',
    ),
  ).toString(36)

export const saidBy = (row: SheetPost): Said => ({
  row: row.row ?? '',
  text: hash([row.text, row.thread, ...(row.own ? [row.own] : [])]),
  where: hash(row.where),
  time: row.scheduledAt ? `${+row.scheduledAt}` : '',
  files: hash(row.files.some((f) => f.on) ? [row.files, row.where] : row.files),
})
const partsOf = (p: PostDTO) => {
  const its = { ...asSaved(p), channels: p.channels.toSorted(), labels: p.labels.toSorted() }
  return Object.fromEntries(PARTS.map((k) => [k, hash(its[k])])) as Made['parts']
}

/** The post that each changed row had: known by the row, by its words, or else by its time. */
export function sameRows(
  made: Record<string, Made> | undefined,
  gone: PostDTO[],
  rows: { row: SheetPost; mark: string }[],
) {
  const found = new Map<string, string>()
  const taken = new Set<string>()
  for (const by of [['row'], ['text', 'where'], ['text'], ['time', 'where'], ['time']] as const) {
    const key = (said?: Said) =>
      said && by.every((k) => said[k]) ? by.map((k) => said[k]).join(' ') : ''
    const old = Map.groupBy(
      gone.filter((p) => !taken.has(p.id)),
      (p) => key(made?.[p.id]?.said),
    )
    const now = Map.groupBy(
      rows.filter((r) => !found.has(r.mark)),
      (r) => key(saidBy(r.row)),
    )
    for (const [k, [r, ...others]] of now) {
      const [p, ...more] = old.get(k) ?? []
      // Of two alike nobody can tell which one it was.
      if (!k || !p || others.length || more.length) continue
      found.set(r.mark, p.id)
      taken.add(p.id)
    }
  }
  return found
}

/** Whether you changed something of it here. */
export const isOwn = (made: Made | undefined, p: PostDTO) =>
  made ? !!made.own || +p.updatedAt !== made.at : +p.updatedAt !== +p.createdAt

/** Whether you changed this part of it here. */
export const isMine = (was: Made | undefined, old: PostDTO, part: Part) =>
  !!was && partsOf(old)[part] !== was.parts[part] && !(part === 'status' && old.status === 'failed')

/** To remember of a post that a row just made or changed. `before`: the same of the one it had. */
export function madeOf(row: SheetPost, p: PostDTO, before?: { old: PostDTO; was?: Made }): Made {
  const parts = partsOf(p)
  // What you changed is still not what a row made.
  if (before?.was)
    for (const k of PARTS) if (isMine(before.was, before.old, k)) parts[k] = before.was.parts[k]
  return {
    at: +p.updatedAt,
    own: !!before && isOwn(before.was, before.old),
    said: saidBy(row),
    parts,
  }
}
