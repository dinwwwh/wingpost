// A plan kept in Trello: the cards of a board as the rows of a spreadsheet.
import { unparse } from 'papaparse'

import { UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { OUT, ROW } from '../plan/columns'
import { type Board, cardsOf } from '../plan/trello'
import { jsonOrThrow } from '../platforms/types'
import { zoned } from '../time'
import { general } from './settings'

const BOARD = new URLSearchParams({
  fields: 'name',
  lists: 'open',
  list_fields: 'name,closed',
  cards: 'open',
  card_fields: 'name,desc,due,dueComplete,closed,isTemplate,idList,labels',
  card_attachments: 'true',
  card_attachment_fields: 'url',
  card_customFieldItems: 'true',
  customFields: 'true',
})

/** `key`: the key and the token of the person's own, with a colon between them. */
const signed = (key?: string) => {
  const [own, token] = key?.split(':') ?? []
  return key
    ? { authorization: `OAuth oauth_consumer_key="${own}", oauth_token="${token}"` }
    : undefined
}

async function ask(inst: Instance, path: string, key?: string, body?: object, method = 'PUT') {
  const res = await inst.fetch(`https://api.trello.com/1/${path}`, {
    method: body ? method : 'GET',
    headers: { ...signed(key), 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
  })
  if (!body && (res.status === 401 || res.status === 404))
    throw new UserError(
      key
        ? 'Trello does not show this board to your key. Copy the key and the token again, from someone who can open the board.'
        : 'This board is private. Give Wingpost a key for it.',
      'FORBIDDEN',
    )
  return jsonOrThrow(res, 'Trello')
}

/** With which key the files of a private board open: not kept longer than Wingpost runs. */
const keys = new WeakMap<Instance, Map<string, string>>()

/** The name and the cards of a board. One that is public needs no key. */
export async function fromTrello(inst: Instance, id: string, key?: string) {
  const board: Board = await ask(inst, `boards/${id}?${BOARD}`, key)
  const cards = cardsOf(board)
  const own = keys.get(inst) ?? new Map<string, string>()
  keys.set(inst, own)
  if (key) for (const url of cards.flatMap((c) => c.files)) own.set(url, key)
  const tz = general(inst).timezone
  const rows = cards.map((c) => {
    const { date, time } = c.at ? zoned(c.at, tz) : { date: '', time: '' }
    return {
      Text: c.text,
      Date: `${date} ${time}`.trim(),
      Channel: c.on,
      Image: c.files.join('\n'),
      Label: c.labels.join(', '),
      Status: c.list,
      [ROW]: c.id,
    }
  })
  return { name: board.name, tabs: [{ name: board.name, csv: unparse(rows) }] }
}

/** Where a file on a card can be had, for some minutes. */
export async function trelloFile(inst: Instance, url: string) {
  const key = keys.get(inst)?.get(url)
  const res = await inst.fetch(url, { headers: signed(key), redirect: 'manual' })
  return res.headers.get('location')
}

/** Says on a card that its post is out: it is done, with the link, and in the list for those. */
export async function markInTrello(
  inst: Instance,
  board: string,
  key: string,
  card: string,
  link: string | null,
) {
  const lists: Board['lists'] = await ask(inst, `boards/${board}/lists?fields=name,closed`, key)
  const out = lists.find((l) => !l.closed && OUT.test(l.name))
  // The link first: a card that is done is not looked at again, should this fail halfway.
  const files: { url: string }[] = link
    ? await ask(inst, `cards/${card}/attachments?fields=url`, key)
    : []
  if (link && !files.some((f) => f.url === link))
    await ask(inst, `cards/${card}/attachments`, key, { url: link }, 'POST')
  await ask(inst, `cards/${card}`, key, { dueComplete: true, ...(out && { idList: out.id }) })
}
