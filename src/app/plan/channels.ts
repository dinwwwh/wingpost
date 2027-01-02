// Where a post goes, as people write it: "IG + FB", "Twitter/X", "Facebook: Our bakery".
import { plainName } from '../from-channel'
import { IS_ALL } from './words'

/** Other names of a network, as `plain` writes them. */
const SHORT: Record<string, string> = {
  'twitter': 'x',
  'tw': 'x',
  'ig': 'instagram',
  'fb': 'facebook',
  'yt': 'youtube',
  'tt': 'tiktok',
  'li': 'linkedin',
  'in': 'linkedin',
  'substack notes': 'substack',
  'insta': 'instagram',
  'tweet': 'x',
  'tweets': 'x',
  'you tube': 'youtube',
  'tik tok': 'tiktok',
  'face book': 'facebook',
  'linked in': 'linkedin',
  'linked-in': 'linkedin',
  'pin': 'pinterest',
  'bsky': 'bluesky',
  'blue sky': 'bluesky',
  'tg': 'telegram',
  'gmb': 'google business',
  'gbp': 'google business',
  'google my business': 'google business',
  'google business profile': 'google business',
  'fanpage': 'facebook',
  'fanpage facebook': 'facebook',
  'trang facebook': 'facebook',
  'página de facebook': 'facebook',
  'page facebook': 'facebook',
  'pagina facebook': 'facebook',
  'facebook-seite': 'facebook',
}

const NETWORK =
  /^(x|facebook|instagram|threads|linkedin|youtube|peertube|bluesky|mastodon|misskey|pixelfed|tumblr|telegram|discord|slack|matrix|line|zalo|viber|wordpress|ghost|blogger|micropub|dev\.?to|nostr|listmonk|buttondown|tiktok|pinterest|substack|reddit|snapchat|google ?business)$/

/** What goes there, or which part of it: "Instagram Reel", "LinkedIn company page", "Facebook (personal)". */
const KIND =
  /(^| )((company|business|fan|brand) )?(company|only|page|profile|account|channel|feed|posts?|reels?|stor(y|ies)|shorts?|carousels?|videos?|thread|personal|social|caption|copy|text)$/

/** Every channel there is, or those picked. */
const ALL = new RegExp(
  `^(?:all|both|any|everywhere|social( media)?|socials|(all|every|any) (the )?(social )?(platform|channel|network|account|social|media)s?|${IS_ALL})$`,
  'i',
)

const STORY = /(^| )stor(y|ies)$/i

export const FORMAT = /^((post|content|media|visual|creative) )?(format|type)s?$/i

/** Without the signs people put before a name: "📸 Instagram". */
const noSigns = (words: string) => words.replace(/\p{Extended_Pictographic}|\uFE0F/gu, '')

const plain = (name?: string | null) =>
  plainName(
    noSigns(name ?? '')
      .trim()
      .replace(/^@/, ''),
  )

/** What a cell names: "X, LinkedIn", "Twitter/X", "IG FB", "Facebook và Instagram". */
export const wordsIn = (cell: string) =>
  noSigns(cell)
    .split(/[,;/&+|()\n•·→]| (?:and|và|und|et|y|e|en|dan|ve|и|[-–—]) /i)
    .map((w) => w.trim())
    .flatMap((w) => (!isNetwork(w) && w.split(' ').every(isNetwork) ? w.split(' ') : [w]))

/** "Instagram Story, Facebook Story", or "Story" */
export const isStory = (cell: string) => {
  const words = wordsIn(cell).filter(Boolean)
  return words.length > 0 && words.every((w) => STORY.test(plain(w)))
}

export function network(word: string) {
  const name = plain(word)
  const bare = name.replace(KIND, '')
  return SHORT[name] ?? SHORT[bare] ?? (NETWORK.test(bare) ? bare : name)
}

/** Whether this names only networks where people write threads: "X, Bluesky". */
export const takesThreads = (cell: string) => {
  const words = wordsIn(cell).filter(Boolean)
  return (
    words.length > 0 &&
    words.every((w) => /^(x|bluesky|mastodon|threads|misskey|nostr)$/.test(network(w)))
  )
}

export const isNetwork = (word: string) => NETWORK.test(network(word))

/** "X" or "IG/FB". */
export const areOn = (words: string) => {
  const all = wordsIn(words).filter(Boolean)
  return all.length > 0 && all.every(isNetwork)
}

/** The network that a tab is for, as its name says: "Instagram", "Facebook posts". */
export function tabOn(name: string) {
  const on = name.trim().replace(/( (posts?|content|calendar|plan|planner|schedule))+$/i, '')
  return on && wordsIn(on).every((w) => !w || isNetwork(w)) ? on : null
}

/**
 * The channels a cell names, by platform, account or group ("X, LinkedIn"), and networks not here.
 * `lost`: it names a place that is none of these ("Our blog").
 */
export function namedIn(
  cell: string,
  chans: {
    id: string
    name: string
    look: string
    account: { name?: string | null; handle?: string | null } | null
  }[],
  groups: { name: string; channels: string[] }[],
  ticks = false,
) {
  const platform = (c: (typeof chans)[number]) => [c.name, c.look.replace('-fb', '')]
  // A group may be called "Friends and family".
  const whole = new Set(
    [
      ...groups.map((g) => g.name),
      ...chans.flatMap((c) => [...platform(c), c.account?.name, c.account?.handle]),
    ].map(plain),
  )
  const isWhole = (w: string) => whole.has(plain(w))
  // "Facebook: Our bakery" is that one alone, of more than one there.
  const exactly = (w: string) =>
    chans.filter((c) =>
      [c.account?.name, c.account?.handle].map(plain).some((name) => {
        const said = plain(w).replace(name.endsWith(')') ? '' : /\)$/, '')
        const on = name && said.endsWith(name) ? said.slice(0, -name.length) : ''
        return platform(c)
          .map(plain)
          .includes(network(on.replace(/[\s:@(–—-]+$/, '')))
      }),
    )
  const exact = new Set<string>()
  const words = (isWhole(cell) ? [cell] : cell.split(/[,;\n]/)).flatMap((w) => {
    if (isWhole(w)) return [w]
    const one = exactly(w)
    for (const c of one) exact.add(c.id)
    return one.length ? [] : wordsIn(w)
  })
  const said = words.map(network)
  const has = (...names: (string | null | undefined)[]) =>
    names.some((n) => !!n && said.includes(plain(n)))
  const ids = groups.filter((g) => has(g.name)).flatMap((g) => g.channels)
  const channels = chans
    .filter(
      (c) =>
        ids.includes(c.id) ||
        exact.has(c.id) ||
        has(...platform(c), c.account?.name, c.account?.handle),
    )
    .map((c) => c.id)
  const here = chans.flatMap(platform).map(plain)
  const missing = words.filter((w, i) => isNetwork(w) && !here.includes(said[i]))
  const lost =
    !ticks && !!cell.trim() && !ALL.test(plain(cell)) && !channels.length && !missing.length
  // Beside one that is here, also a name nobody knows: "Facebok, X".
  const isKnown = (w: string) =>
    isNetwork(w) || isWhole(w) || ALL.test(plain(w)) || KIND.test(plain(w))
  if (!lost && !ticks)
    missing.push(...words.filter((w) => w && !ALL.test(plain(cell)) && !isKnown(w)))
  return { channels, missing, lost }
}

/** What a row says in other words on some of these channels (`on`), by their ids. */
export const ownWords = (
  row: { text: string; own?: { on: string; text: string }[] },
  chans: Parameters<typeof namedIn>[1],
  groups: Parameters<typeof namedIn>[2],
  on: string[],
) =>
  Object.fromEntries(
    (row.own ?? []).flatMap((o) =>
      namedIn(o.on, chans, groups)
        .channels.filter((id) => on.includes(id) && o.text !== row.text)
        .map((id) => [id, o.text]),
    ),
  )

/** The files of a row, with the channels (of `to`) that do not get each: some networks have their own. */
export function filesFor<T extends { part: number; on?: string }>(
  files: T[],
  chans: Parameters<typeof namedIn>[1],
  groups: Parameters<typeof namedIn>[2],
  to: string[],
) {
  const own = files.map((f) => f.on && namedIn(f.on, chans, groups).channels)
  return files.flatMap(({ on: _, ...f }, i) => {
    const mine = own[i]
    const skip = to.filter((id) =>
      mine ? !mine.includes(id) : files.some((x, n) => x.part === f.part && own[n]?.includes(id)),
    )
    if (!skip.length) return [f]
    return skip.length < to.length ? [{ ...f, skip }] : []
  })
}

/** Whether the post of a row is a story on these channels: a "Story" for others is a tale to tell. */
export const asStory = (
  row: { story?: true },
  chans: { id: string; story: unknown }[],
  on: string[],
) => !!row.story && on.length > 0 && on.every((id) => chans.find((c) => c.id === id)?.story)
