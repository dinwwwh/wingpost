// A Google Sheet with Wingpost's script in it: read, and told which posts are out.
import { parse } from 'papaparse'

import { UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { fetchPublic } from '../../core/public-fetch'
import { isOver, isText, LINK_TO_IT, named, OUT, STATUS, TICKED } from '../plan/columns'
import { type Tab, tabsIn } from '../plan/excel'

/** Google lets a script read 50 MB, which are a third more as text. */
const MAX = 70_000_000
const DRIVE = /\bdrive\.google\.com\/(?:file\/d\/|(?:open|uc)\?(?:\w+=\w+&)*id=)([\w-]{20,})/g

type Answer = { name: string; type?: string; file?: string }
const ask = async (inst: Instance, url: string): Promise<Answer | null> =>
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

/** Says in the row with this text that its post is out, where the sheet has a column for that. */
export async function markInSheet(inst: Instance, url: string, text: string, link: string | null) {
  // As it is now: rows move.
  const { tabs } = await fromScript(inst, url)
  for (const tab of tabs) {
    const rows = parse<string[]>(tab.csv).data
    // Its links and hashtags may have come from other cells.
    const has = (c: string) => {
      const words = c.trim()
      return !!words && (words === text || text.startsWith(words + '\n\n'))
    }
    for (const [y, row] of rows.entries()) {
      if (!row.some(has)) continue
      const heads = rows
        .slice(0, y)
        .findLast((r) => r.some((c) => isText(named(c))))
        ?.map(named)
      // The same words may go out again later: the first that is not marked yet.
      if (!heads || row.some((c, x) => isOver(heads[x] ?? '', c))) continue
      const cells = heads.flatMap((name, x) => {
        const used = rows.map((r) => r[x] ?? '').find((c) => OUT.test(c))
        const words = STATUS.test(name)
          ? [...(used ? [used] : []), 'Published', 'Posted', 'Done']
          : TICKED.test(name)
            ? [true]
            : LINK_TO_IT.test(name) && link && !row[x]?.trim()
              ? [link]
              : null
        return words ? [{ row: y + 1, column: x + 1, words }] : []
      })
      if (cells.length)
        await inst.fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ tab: tab.name, cells }),
        })
      return
    }
  }
}
