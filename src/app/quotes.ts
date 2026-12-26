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
 * True when what a channel got is the main text with only its link here changed: it has no version
 * of its own, so it follows the main text when that is changed or used again.
 */
export function isMain(text: string, sent: string) {
  const [link, ...more] = text.matchAll(OWN_POST)
  if (!link || more.length) return false
  const [before, after] = [text.slice(0, link.index), text.slice(link.index + link[0].length)]
  return (
    sent === withQuotes(text, () => null) ||
    (sent.startsWith(before) &&
      sent.endsWith(after) &&
      /^https?:\/\/\S+$/.test(sent.slice(before.length, sent.length - after.length)))
  )
}

/** Where a quoted post went for a channel: on it, else on another account of the same platform. */
export const sentFor = <T extends { channelId: string }>(
  channelId: string,
  targets: T[],
  alike: (id: string) => boolean,
) => targets.find((t) => t.channelId === channelId) ?? targets.find((t) => alike(t.channelId))

/** How a post that links to `quoted` looks on a channel, before it goes out there. */
export function quoteOn(
  channelId: string,
  words: string,
  quoted: {
    id: string
    targets: { channelId: string; status: string; remoteUrl: string | null; takedown: unknown }[]
  },
  alike: (id: string) => boolean,
) {
  const t = sentFor(channelId, quoted.targets, alike)
  /** Null when it has none there, undefined when it is not out yet. */
  const link = !t || t.takedown ? null : t.status === 'published' ? t.remoteUrl : undefined
  return {
    link,
    // Not out yet, its link is not known: the post itself shows below the words.
    words: withQuotes(words, (id) => (id === quoted.id ? (link ?? null) : undefined)),
    shows: link !== null && quotedIn(words).includes(quoted.id),
  }
}
