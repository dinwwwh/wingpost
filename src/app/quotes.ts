// A link here to a post of yours ("https://wingpost.example.com/?post=…", what Quote writes). Each
// channel gets the post's link there in its place. Shared by the server and the composer.
const OWN_POST =
  /https?:\/\/[^\s<>?#]{1,300}\?post=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?![\w-])/gi

/** The posts here that a text links to. */
export const quotedIn = (text: string) => [...text.matchAll(OWN_POST)].map((m) => m[1])

/** The text with each such link changed for what `to` gives: null takes it out, undefined leaves it. */
export function withQuotes(
  text: string,
  to: (id: string, link: string) => string | null | undefined,
) {
  let out = ''
  let last = 0
  for (const m of text.matchAll(OWN_POST)) {
    const link = to(m[1], m[0])
    out += text.slice(last, m.index)
    // Taken out with the space before it.
    out = link === null ? out.trimEnd() : out + (link ?? m[0])
    last = m.index + m[0].length
  }
  out += text.slice(last)
  return out === text ? text : out.trimStart()
}

/** What a post says in a list or a message: without the long link of a post it quotes. */
export const unquoted = (text: string) => withQuotes(text, () => null) || text

/**
 * What a post says, to name it by: its main text, unless every channel has words of its own, as
 * nobody gets the main text then. `own`: the words of each channel, null where it takes the main.
 */
export const says = (text: string, own: (string | null)[], thread: string[]) =>
  unquoted(
    [own.length && !own.includes(null) ? '' : text, ...own, ...thread, text].find((t) =>
      t?.trim(),
    ) ?? '',
  )
/** The words of each channel of a post, as `says` takes them. */
export const ownWords = (p: {
  channels: string[]
  overrides: Record<string, string>
  targets: { channelId: string; asSent: boolean }[]
}) =>
  p.channels.map((id) =>
    // The main text, only with a link filled in.
    p.targets.find((t) => t.channelId === id)?.asSent ? null : (p.overrides[id] ?? null),
  )

/**
 * Where a quoted post went for a channel: on it, else on another account of the same platform. Else
 * where it has a page anyone can open. `look`: the platform of a channel.
 */
export function sentFor<
  T extends { channelId: string; status: string; remoteUrl: string | null; takedown: unknown },
>(channelId: string, targets: T[], look: (id: string) => string | undefined) {
  // One that is out before one that failed there, and one with a link before one that has none
  // (an email to a list that only its owner fills).
  const on = (x: string | undefined) => {
    const all = x ? targets.filter((t) => look(t.channelId) === x) : []
    const out = all.filter((t) => t.status === 'published' && !t.takedown)
    return out.find((t) => t.remoteUrl) ?? out[0] ?? all[0]
  }
  const pages = PAGES.flatMap(([x]) => on(x) ?? [])
  return (
    targets.find((t) => t.channelId === channelId) ??
    on(look(channelId)) ??
    // Not one that failed there, when another has it.
    pages.find((t) => t.status !== 'failed' && !t.takedown) ??
    pages[0]
  )
}
/** Where a post is a page of its own, and what it is. */
const PAGES = [
  ['wordpress', 'article'],
  ['ghost', 'article'],
  ['blogger', 'article'],
  ['micropub', 'article'],
  ['devto', 'article'],
  ['youtube', 'video'],
  ['peertube', 'video'],
  ['buttondown', 'article'],
  // Last: only a list that anyone can join has pages to link to.
  ['listmonk', 'article'],
  ['x-article', 'article'],
  ['nostr-article', 'article'],
  ['bluesky-article', 'article'],
] as const
export const pageOn = (look: string | undefined) => PAGES.find((x) => x[0] === look)?.[1]

/** How a post that links to `quoted` looks on a channel, before it goes out there. */
export function quoteOn(
  channelId: string,
  words: string,
  quoted: {
    id: string
    targets: { channelId: string; status: string; remoteUrl: string | null; takedown: unknown }[]
  },
  look: (id: string) => string | undefined,
) {
  const t = sentFor(channelId, quoted.targets, look)
  /** It is not there, and gets the link of this. */
  const page = t && look(channelId) !== look(t.channelId) ? pageOn(look(t.channelId)) : undefined
  /** Null when it has none there, undefined when it is not out yet. */
  const link = !t || t.takedown ? null : t.status === 'published' ? t.remoteUrl : undefined
  return {
    link,
    page,
    // Not out yet, its link is not known: the post itself shows below the words.
    words: withQuotes(words, (id) => (id === quoted.id ? (link ?? null) : undefined)),
    // A page has a card of its own, once its link is known.
    shows: (page ? link === undefined : link !== null) && quotedIn(words).includes(quoted.id),
  }
}
