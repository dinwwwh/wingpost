/** Where anyone can look at an account, by how its platform looks. `name` is its handle there. */
const PROFILES: Record<string, { on: string; at: (name: string, id: string) => string }> = {
  instagram: { on: 'Instagram', at: (name) => `https://www.instagram.com/${name}/` },
  tiktok: { on: 'TikTok', at: (name) => `https://www.tiktok.com/@${name}` },
  youtube: { on: 'YouTube', at: (name) => `https://www.youtube.com/@${name}` },
  facebook: { on: 'Facebook', at: (name, id) => `https://www.facebook.com/${name || id}` },
  x: { on: 'X', at: (name) => `https://x.com/${name}` },
  threads: { on: 'Threads', at: (name) => `https://www.threads.com/@${name}` },
  bluesky: { on: 'Bluesky', at: (name) => `https://bsky.app/profile/${name}` },
  mastodon: { on: 'Mastodon', at: onServer((name) => `@${name}`) },
  misskey: { on: 'Misskey', at: onServer((name) => `@${name}`) },
  pixelfed: { on: 'Pixelfed', at: onServer((name) => name) },
  peertube: { on: 'PeerTube', at: onServer((name) => `c/${name}`) },
  pinterest: { on: 'Pinterest', at: (name) => `https://www.pinterest.com/${name}/` },
  tumblr: { on: 'Tumblr', at: (name) => `https://${name}.tumblr.com/` },
  telegram: { on: 'Telegram', at: (name) => `https://t.me/${name}` },
  line: { on: 'LINE', at: (name) => `https://line.me/R/ti/p/@${name}` },
  blogger: { on: 'Blogger', at: (name) => `https://${name}` },
  micropub: { on: 'Blog', at: (name) => `https://${name}` },
  devto: { on: 'dev.to', at: (name) => `https://dev.to/${name}` },
}
/** "ana@server.example", where each account is on a server of its own. */
function onServer(path: (name: string) => string) {
  return (handle: string) => {
    const [name, host] = handle.split('@')
    return host ? `https://${host}/${path(name)}` : ''
  }
}

/** The page of an account and the name of its platform; null where there is none to show. */
export function profileOf(look: string, handle: string | null, id: string | null) {
  const on = Object.hasOwn(PROFILES, look) && PROFILES[look]
  const name = handle?.replace(/^@/, '') ?? ''
  const url = on && (name || look === 'facebook') && id && URL.parse(on.at(name, id))?.href
  return url ? { on: on.on, name: name || null, url } : null
}

/** Those with servers of their own have names with the server in it. */
const ON_SERVERS = ['mastodon', 'misskey', 'pixelfed', 'peertube']
/** The name in what was typed: "@ana", or the link of the account, as "Share profile" gives it. */
export function nameFrom(typed: string, look: string) {
  const words = typed.trim()
  const url = URL.parse(words)
  if (!url?.protocol.startsWith('http')) return words.replace(/^@/, '')
  // "njump.me/npub1...", "matrix.to/#/@bob:matrix.org"
  const own = { nostr: /(?:npub|nprofile)1[0-9a-z]+/, matrix: /(?<=@)[^/?]+/ }[look]?.exec(url.href)
  if (own) return own[0]
  // ".../@ana/videos", ".../profile/ana.example", ".../ana/reels"
  const found =
    /\/@([^/]+)/.exec(url.pathname) ??
    /\/(?:profile|channel|c|video-channels|user|stories)\/([^/]+)/.exec(url.pathname) ??
    (look === 'tumblr' ? /^(?!www\.)([\w-]+)\.tumblr\.com$/.exec(url.hostname) : null) ??
    // Not the link of a post: instagram.com/p/...
    /^\/(?!(?:p|reels?|tv|explore)\/)([^/]+)/.exec(url.pathname)
  const name = new URLSearchParams(`name=${found?.[1] ?? ''}`).get('name')!
  return name && ON_SERVERS.includes(look) && !name.includes('@') ? `${name}@${url.host}` : name
}
