// A link here to a post of yours ("https://wingpost.example.com/?post=…", what Quote writes). Each
// channel gets the post's link there in its place. Shared by the server and the composer.
const OWN_POST =
  /\s*https?:\/\/[^\s<>]+?[?&]post=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?![\w-])/gi

/** The posts here that a text links to. */
export const quotedIn = (text: string) => [...text.matchAll(OWN_POST)].map((m) => m[1])

/** The text with each such link changed for what `to` gives: null takes it out, undefined leaves it. */
export function withQuotes(
  text: string,
  to: (id: string, link: string) => string | null | undefined,
) {
  const out = text.replace(OWN_POST, (all: string, id: string) => {
    const link = to(id, all.trim())
    return link === undefined ? all : link === null ? '' : /^\s*/.exec(all)![0] + link
  })
  return out === text ? text : out.trimStart()
}

/** Where a quoted post went for a channel: on it, else on another account of the same platform. */
export const sentFor = <T extends { channelId: string }>(
  channelId: string,
  targets: T[],
  alike: (id: string) => boolean,
) => targets.find((t) => t.channelId === channelId) ?? targets.find((t) => alike(t.channelId))
