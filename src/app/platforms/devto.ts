import { atPlaces, placed } from '../photo-places'
import { articleOf, asImage, type Photos, photosIn } from './article'
import { articleWords } from './count'
import { plain } from './mastodon'
import {
  among,
  ApiError,
  AuthExpiredError,
  jsonOrThrow,
  type Metrics,
  must,
  type Platform,
  type PlatformCtx,
  type RemoteReply,
} from './types'

const API = 'https://dev.to/api/'

async function api(ctx: PlatformCtx, what: string, path: string, article?: object, id?: string) {
  const res = await ctx.fetch(`${API}${path}`, {
    method: id ? 'PUT' : article ? 'POST' : 'GET',
    headers: {
      'api-key': ctx.keys.apiKey?.trim() ?? '',
      'accept': 'application/vnd.forem.api-v1+json',
      ...(article && { 'content-type': 'application/json' }),
    },
    body: article && JSON.stringify({ article }),
  })
  if (res.status === 401)
    throw new AuthExpiredError(
      'dev.to does not take this API key. Make a new one there in Settings › Extensions.',
    )
  return jsonOrThrow(res, what)
}

const change = (ctx: PlatformCtx, what: string, id: string, article: object) =>
  api(ctx, what, `articles/${id}`, article, id)

/** The newest articles from `since`, as they are out. */
async function newest(ctx: PlatformCtx, since = new Date(0), many = 100): Promise<any[]> {
  const all: any[] = await api(ctx, 'dev.to articles', `articles/me/published?per_page=${many}`)
  return all.filter((x) => new Date(x.published_at) >= since)
}

/** What dev.to would take for something else. Not in code. */
const TYPED = new RegExp(
  [
    '```[^]*?(?:```|(?![^]))|`[^`\\n]+`',
    // A button of ours, and a player: a line of its own. A link it takes for no video fails the post.
    '^\\[\\[([^[\\]\\n]+)\\]\\]\\((\\S+)\\)[ \\t]*$',
    '^(https://(?:(?:www|m)\\.)?(?:youtube\\.com/(?:watch\\?(?:\\S*&)?v=|shorts/)|youtu\\.be/)[\\w-]{11}(?![\\w-])\\S*)$',
    '^(https://vimeo\\.com/\\d+\\S*)$',
    // Its own tags, but for those that someone writes on purpose.
    '(\\{%(?! *(?:end)?(?:embed|cta|details|card|katex)\\b)|\\{\\{)',
    // A hashtag that starts a line is no heading, and a row of tildes starts no code.
    '^ {0,3}(#+(?![# \\n])|~{3,})',
    '^( *)• +',
  ].join('|'),
  'gm',
)

/** The words as the Markdown of dev.to, which has a few signs of its own. */
const content = (text: string, photos: Photos) =>
  atPlaces(text, (n) => (photos.has(n) ? `\n${asImage(photos.get(n)!, n)}\n` : ''))
    .replace(TYPED, (m, button, to, youtube, vimeo, own, starts, item) => {
      if (button) return `{% cta ${to} %} ${button} {% endcta %}`
      if (youtube) return `{% embed ${youtube} %}`
      if (vimeo) return `{% vimeo ${vimeo} %}`
      if (own) return `{% raw %}${own}{% endraw %}`
      if (starts) return `\\${starts}`
      return item === undefined ? m : `${item}- `
    })
    // There, a line at the very start would open the settings of the article.
    .replace(/^---/, '\n---')

/** The photos after the words, which are shown from here. */
const PHOTOS = /(?:\n\n!\[[^\]\n]*\]\(\S+\/media\/\S+[?&]sig=\w+(?:(?!photo=)\S)*\))+$/

/** It takes four, of letters and digits only. */
const tagsOf = (tags: string[]) =>
  tags
    .map((t) => t.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]/gu, ''))
    .filter((t) => t && t.length <= 30)
    .slice(0, 4)

export const devto: Platform = {
  id: 'devto',
  name: 'dev.to',
  short: 'dev',
  limit: 70_000,
  about: 'Publish articles on dev.to, and see what people say about them.',
  hint: 'Make an API key on dev.to and paste it here.',
  fields: [{ key: 'apiKey', label: 'API key', placeholder: 'rkkc…', secret: true }],
  guest: {
    they: 'On dev.to, open Settings, then Extensions, and make an API key named Wingpost. It can publish for you. You can revoke it there any time.',
    link: { href: 'https://dev.to/settings/extensions', label: 'Open dev.to' },
  },
  guide: () => [
    {
      title: 'Make an API key',
      text: 'On dev.to, open Settings, then Extensions. Under DEV Community API Keys, type Wingpost and press Generate API Key. Open the new key, and paste it here.',
      link: { href: 'https://dev.to/settings/extensions', label: 'Open dev.to' },
      perms: true,
    },
  ],
  permissions: [
    {
      id: 'key',
      label: 'API key',
      why: 'Publishes and changes your articles, and reads their numbers and comments. You can revoke it any time.',
      need: 'required',
    },
  ],
  oauth: false,
  threads: false,
  firstComment: false,
  original: true,
  summary: true,
  ai: 'words',
  media: {
    maxImages: 20,
    noVideo: 'takes no videos. Put a YouTube link on a line of its own: it becomes a player.',
    byUrl: 'lasting',
    jpeg: true,
  },

  async test(ctx) {
    const me = await api(ctx, 'dev.to account check', 'users/me')
    return {
      id: String(me.id),
      name: me.name || me.username,
      handle: me.username,
      picture: me.profile_image || undefined,
    }
  },

  async publish(ctx, [part], progress) {
    // Out already, though its answer was lost.
    if (progress.done[0]) {
      const one = (await newest(ctx)).find((x) => String(x.id) === progress.done[0])
      return { id: progress.done[0], url: one?.url }
    }
    const { title, body, tags } = articleOf(part)
    const { between, others } = placed(body, part.media)
    const photos: Photos = new Map()
    for (const m of between) photos.set(m.n!, { url: await m.publicUrl(2000, true), alt: m.alt })
    const [top, ...rest] = await Promise.all(others.map((m) => m.publicUrl(2000, true)))
    const after = rest.map((url, i) => `\n\n${asImage({ url, alt: others[i + 1].alt })}`)
    progress.sending(0)
    const r = await api(ctx, 'dev.to article', 'articles', {
      title,
      body_markdown: content(body, photos) + after.join(''),
      published: true,
      tags: tagsOf(tags),
      ...(top && { main_image: top }),
      ...(part.original && { canonical_url: part.original }),
      ...(part.summary && { description: part.summary }),
      ...(part.ai && { ai_disclosure_level: 'some_ai' }),
    })
    const id = String(must(r.id, 'dev.to article'))
    progress.created(0, id)
    return { id, url: r.url }
  },

  async remove(ctx, { id }) {
    // An app can only make a draft of it again.
    await change(ctx, 'Taking the article off dev.to', id, { published: false }).catch((e) => {
      if (!(e instanceof ApiError) || e.status !== 404) throw e
    })
  },

  async edit(ctx, { ids: [id], text }) {
    const now = await api(ctx, 'dev.to article check', `articles/${id}`)
    const { title, body, tags } = articleWords(text)
    return change(ctx, 'Changing the article on dev.to', id, {
      title,
      body_markdown:
        content(body, photosIn(now.body_markdown)) + (PHOTOS.exec(now.body_markdown)?.[0] ?? ''),
      ...(tags.length && { tags: tagsOf(tags) }),
    })
  },

  async find(ctx, { parts, since, done }) {
    const { title } = articleOf(parts[0])
    const all = (await newest(ctx, since)).map((x) => ({ ...x, id: String(x.id) }))
    return among(all, done, (x) => x.title === title)
  },

  posts: async (ctx, since) =>
    (await newest(ctx, since)).map((x) => ({
      id: String(x.id),
      url: x.url,
      at: new Date(x.published_at),
      // How it starts: the whole article is there.
      text: [x.title, x.description].filter(Boolean).join('\n\n'),
      files: x.cover_image ? 'photo' : undefined,
    })),

  // It takes 40 questions a minute, and one tells the comments of one article.
  inboxEvery: 30,
  async fetchReplies(ctx, since) {
    const me = await api(ctx, 'dev.to account check', 'users/me')
    const out: RemoteReply[] = []
    const talked = (await newest(ctx, undefined, 30)).filter((x) => x.comments_count).slice(0, 15)
    for (const x of talked) {
      await ctx.wait(300)
      const read = (all: any[], root?: string, under = String(x.id)) => {
        for (const c of all) {
          const createdAt = new Date(c.created_at)
          // A deleted one has nobody, but may have answers.
          if (c.user?.username && createdAt >= since) {
            const mine = c.user.username === me.username
            const about = {
              remoteId: c.id_code,
              text: plain(c.body_html ?? ''),
              createdAt,
              url: `https://dev.to/${c.user.username}/comment/${c.id_code}`,
              postRemoteId: under,
            }
            if (!mine)
              out.push({
                ...about,
                threadKey: root ?? c.id_code,
                authorName: c.user.name || c.user.username,
                authorHandle: c.user.username,
              })
            else if (root) out.push({ ...about, mine: true })
          }
          read(c.children ?? [], root ?? c.id_code, c.id_code)
        }
      }
      read(await api(ctx, 'dev.to comments', `comments?a_id=${x.id}`))
    }
    return out
  },

  async metrics(ctx, ids) {
    const out: Record<string, Metrics> = {}
    for (const x of await newest(ctx, undefined, 1000))
      if (ids.includes(String(x.id)))
        out[x.id] = {
          impressions: x.page_views_count ?? 0,
          likes: x.public_reactions_count ?? 0,
          reposts: 0,
          replies: x.comments_count ?? 0,
        }
    return out
  },
}
