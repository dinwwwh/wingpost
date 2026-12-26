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

/** Where a quoted post went for a channel: on it, else on another account of the same platform. */
export const sentFor = <T extends { channelId: string }>(
  channelId: string,
  targets: T[],
  alike: (id: string) => boolean,
) => targets.find((t) => t.channelId === channelId) ?? targets.find((t) => alike(t.channelId))
