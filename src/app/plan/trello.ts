// The cards of a board in Trello, each as a post: as its API and its export give them.
import { isNetwork, tabOn } from './channels'
import { FILE, NEVER, OUT } from './columns'

export type Board = {
  name: string
  lists: { id: string; name: string; closed: boolean }[]
  /** Of a dropdown, what can be picked. */
  customFields?: { options?: { id: string; value: { text?: string } }[] }[]
  cards: {
    id: string
    name: string
    desc: string
    due: string | null
    dueComplete?: boolean
    closed: boolean
    isTemplate?: boolean
    idList: string
    labels: { name: string }[]
    customFieldItems?: { idValue?: string | null }[]
    attachments?: { url: string }[]
  }[]
}

/** The board from its address. Null for any other words. */
export const inTrello = (link: string) =>
  /^https:\/\/(?:www\.)?trello\.com\/b\/(\w{8})(?:[/?#]\S*)?$/.exec(link.trim())?.[1] ?? null

/** Less those done or put away. `list`: where a card stands, unless that only names a network. */
export function cardsOf(board: Board) {
  const choices = new Map(
    board.customFields?.flatMap((f) => f.options ?? []).map((o) => [o.id, o.value.text ?? '']),
  )
  const open = new Map(
    board.lists
      .filter((l) => !l.closed && !OUT.test(l.name) && !NEVER.test(l.name))
      .map((l) => [l.id, l.name]),
  )
  return board.cards
    .filter((c) => !c.closed && !c.dueComplete && !c.isTemplate && open.has(c.idList))
    .map((c) => {
      const list = open.get(c.idList)!
      const labels = c.labels.map((l) => l.name).filter(Boolean)
      // Where it goes: by its labels, what is picked in a dropdown, or the list it is in.
      const places = [
        ...labels,
        ...(c.customFieldItems ?? []).map((f) => choices.get(f.idValue ?? '') ?? ''),
      ].filter(isNetwork)
      const network = tabOn(list)
      // A link pasted there is "[https://a.example](https://a.example "smartCard-inline")".
      const words = c.desc
        .replace(/ "smartCard-\w+"\)/g, ')')
        .replace(/\[(https?:\/\/[^\]\s]+)\]\(\1\)/g, '$1')
        .replace(/\\([^\p{L}\p{N}\s])/gu, '$1')
      return {
        id: c.id,
        text: words.trim() || c.name,
        at: c.due ? new Date(c.due) : null,
        on: [...new Set([...places, ...(network ? [network] : [])])].join(', '),
        files: (c.attachments ?? []).map((a) => a.url).filter((url) => FILE.test(url)),
        labels: labels.filter((l) => !isNetwork(l)),
        list: network ? '' : list,
      }
    })
}
