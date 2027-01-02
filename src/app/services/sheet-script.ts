// A Google Sheet with Wingpost's script in it: read, and told which posts are out.
import { parse, unparse } from 'papaparse'

import { UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { fetchPublic } from '../../core/public-fetch'
import { isOver, isText, LINK_TO_IT, named, OUT, STATUS, TICKED } from '../plan/columns'
import { type Tab, tabsIn } from '../plan/excel'
import { readSheet, type SheetPost } from '../plan/read'
import { SetupError } from '../platforms/types'
import { general } from './settings'

/** Google lets a script read 50 MB, which are a third more as text. */
const MAX = 70_000_000
const DRIVE = /\bdrive\.google\.com\/(?:file\/d\/|(?:open|uc)\?(?:\w+=\w+&)*id=)([\w-]{20,})/g

type Answer = { name: string; type?: string; file?: string }
const ask = async <T = Answer>(inst: Instance, url: string): Promise<T | null> =>
  await fetchPublic(inst, url, MAX)
    .then((r) => r.text())
    .then((text) => JSON.parse(text))
    .catch(() => null)

/** Through which script a file in Google Drive can be had that a sheet names: not everyone may see it. */
const scripts = new WeakMap<Instance, Map<string, string>>()
export async function driveFile(inst: Instance, id: string) {
  const url = scripts.get(inst)?.get(id)
  const got = url ? await ask(inst, `${url}?file=${id}`) : null
  if (!got?.file) return null
  return new Response(Buffer.from(got.file, 'base64'), {
    headers: {
      'content-type': got.type ?? '',
      'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(got.name)}`,
    },
  })
}

export async function fromScript(
  inst: Instance,
  url: string,
): Promise<{ name: string; tabs: Tab[] }> {
  const got = await ask(inst, url)
  if (!got?.file)
    throw new UserError(
      'The script in this sheet does not answer. In Apps Script, press Deploy › New deployment, let Anyone have access, and paste the address it gives then.',
    )
  const tabs = await tabsIn(new Blob([Buffer.from(got.file, 'base64')]))
  const own = scripts.get(inst) ?? new Map<string, string>()
  scripts.set(inst, own)
  for (const { csv } of tabs) for (const [, id] of csv.matchAll(DRIVE)) own.set(id, url)
  return { name: got.name, tabs }
}

/**
 * Says in the row of a post that it is out, where the sheet has a column for that. `isHere`: whether
 * the plan that is followed has this tab.
 */
export async function markInSheet(
  inst: Instance,
  url: string,
  post: Pick<SheetPost, 'text' | 'thread' | 'scheduledAt'>,
  link: string | null,
  isHere: (tab: Tab) => boolean,
  dayFirst?: boolean,
) {
  // As it is now: rows move.
  const { tabs } = await fromScript(inst, url)
  // Its links and hashtags may have come from other cells.
  const has = (c: string) => {
    const words = c.normalize('NFC').trim()
    // A whole thread may be in one cell: "1/ …", "2/ …".
    const isThread =
      post.thread.length > 0 &&
      words.startsWith(post.text.split('\n')[0]) &&
      post.thread.every((t) => words.includes(t))
    return !!words && (words === post.text || post.text.startsWith(words + '\n\n') || isThread)
  }
  const tz = general(inst).timezone
  const found = tabs.filter(isHere).flatMap((tab) => {
    const rows = parse<string[]>(tab.csv).data
    return rows.flatMap((row, y) => {
      const col = row.findIndex(has)
      const head = rows.slice(0, y).findLast((r) => isText(named(r[col] ?? '')))
      const names = (head ?? []).map(named)
      if (col < 0 || !head || row.some((c, x) => isOver(names[x] ?? '', c))) return []
      const [read] = readSheet(unparse([head, row]), tz, dayFirst, tab.name).posts
      return [{ tab, rows, row, y, names, at: read?.scheduledAt }]
    })
  })
  // The same words may go out twice: then the time says which, or else none is marked.
  const it =
    found.length > 1 ? found.find((x) => x.at && +x.at === +(post.scheduledAt ?? 0)) : found[0]
  const cells = it?.names.flatMap((name, x) => {
    const used = it.rows.map((r) => r[x] ?? '').find((c) => OUT.test(c))
    const words = STATUS.test(name)
      ? [...(used ? [used] : []), 'Published', 'Posted', 'Done']
      : TICKED.test(name)
        ? [true]
        : LINK_TO_IT.test(name) && link && !it.row[x]?.trim()
          ? [link]
          : null
    return words ? [{ row: it.y + 1, column: x + 1, words }] : []
  })
  if (!it || !cells?.length) return
  const res = await inst.fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tab: it.tab.name, cells }),
  })
  await res.body?.cancel()
  // Google keeps what a script answers at an address of its own.
  const to = res.headers.get('location')
  const said = to ? await ask<{ ok: boolean }>(inst, to) : null
  if (!said) throw new Error('The script in this sheet did not answer.')
  if (!said.ok) throw new SetupError('The sheet took no mark for a post that is out.')
}
