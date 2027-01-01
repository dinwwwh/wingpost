import { decodeHTML } from 'entities/decode'

import { placed } from '../photo-places'
import { article, articleOf, escape, type Photos, photosIn, type Style } from './article'
import { articleWords, siteOf } from './count'
import { plain } from './mastodon'
import {
  among,
  ApiError,
  AuthExpiredError,
  fileName,
  jsonOrThrow,
  type MediaFile,
  type Metrics,
  must,
  type Platform,
  type PlatformCtx,
  type RemoteReply,
  REPLY_PAGES,
  sentNothing,
  SetupError,
} from './types'

/**
 * `api`: where the site says its API is. `moderates`: may see and approve comments that wait.
 * `bearer` and `host`: signed in at WordPress.com (wordpress-com.ts).
 */
export type WordPressToken = {
  api: string
  id: number
  moderates: boolean
  bearer?: string
  host?: string
}

function site(ctx: PlatformCtx): URL {
  const at = siteOf(ctx.keys.site ?? '')
  if (!at) throw new SetupError('The website should look like example.com')
  return at
}

const hostOf = (ctx: PlatformCtx): string => ctx.token?.host ?? site(ctx).host

/** Asks the site where its API is: its home page says so in a header, unless a cache drops it. */
async function findApi(ctx: PlatformCtx) {
  const home = site(ctx)
  const res = await ctx.fetch(home)
  void res.body?.cancel()
  const said = /<(https:\/\/[^>]+)>;\s*rel="https:\/\/api\.w\.org\/"/.exec(
    res.headers.get('link') ?? '',
  )?.[1]
  if (said?.startsWith(`${DOT_COM}/`))
    throw new SetupError(
      `${home.host} is at WordPress.com, which takes no app password. Add it as a WordPress.com channel instead.`,
    )
  return said ?? new URL('wp-json/', home.href.replace(/\/?$/, '/')).href
}

/** Where the API of every blog at WordPress.com is. */
export const DOT_COM = 'https://public-api.wordpress.com'

/** An address of the API. Without pretty links it is a parameter: /?rest_route=/wp/v2/posts */
function at(api: string, path: string, query: Record<string, string> = {}) {
  const url = new URL(api)
  const route = url.searchParams.get('rest_route')
  if (url.origin === DOT_COM) url.pathname += `/${path}`
  else if (route === null) url.pathname = `${url.pathname.replace(/\/$/, '')}/wp/v2/${path}`
  else url.searchParams.set('rest_route', `/wp/v2/${path}`)
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v)
  return url
}

/** Known from the last test, or from one now. */
async function signedIn(ctx: PlatformCtx): Promise<WordPressToken> {
  if (!ctx.token) await wordpress.test(ctx)
  return ctx.token
}

type Init = {
  method?: string
  query?: Record<string, string>
  json?: unknown
  body?: Blob
  headers?: Record<string, string>
}
async function call(ctx: PlatformCtx, path: string, init: Init = {}) {
  const { api, bearer } = await signedIn(ctx)
  // As WordPress shows it, in groups of four.
  const key = () => `${ctx.keys.username.trim()}:${ctx.keys.appPassword.replace(/\s/g, '')}`
  return ctx.fetch(at(api, path, init.query), {
    method: init.method ?? (init.json || init.body ? 'POST' : 'GET'),
    headers: {
      authorization: bearer ? `Bearer ${bearer}` : `Basic ${Buffer.from(key()).toString('base64')}`,
      ...(init.json ? { 'content-type': 'application/json' } : {}),
      ...init.headers,
    },
    body: init.json ? JSON.stringify(init.json) : init.body,
  })
}

export async function api(ctx: PlatformCtx, what: string, path: string, init?: Init) {
  const res = await call(ctx, path, init)
  if (res.status === 401)
    throw new AuthExpiredError(
      ctx.token.bearer
        ? 'WordPress.com signed Wingpost out. Reconnect WordPress.com.'
        : `${site(ctx).host} does not take this username and app password. If both are right, its server or a security plugin holds the password back.`,
    )
  return jsonOrThrow(res, what)
}

const gone = (e: unknown) => {
  // 410: in the bin already.
  if (!(e instanceof ApiError) || ![404, 410].includes(e.status)) throw e
}

/** A block as WordPress's editor writes it, so that it can be changed there like any other. */
function block(name: string, inner: string, is?: object) {
  // It stands in a comment, which "--" could end.
  const about = is ? ` ${JSON.stringify(is).replaceAll('--', '\\u002d\\u002d')}` : ''
  return `<!-- wp:${name}${about} -->\n${inner}\n<!-- /wp:${name} -->`
}
const STYLE: Style = {
  paragraph: (words) => block('paragraph', `<p>${words}</p>`),
  heading: (words, level) =>
    block(
      'heading',
      `<h${level} class="wp-block-heading">${words}</h${level}>`,
      level > 2 ? { level } : undefined,
    ),
  quote: (words) => block('quote', `<blockquote class="wp-block-quote">${words}</blockquote>`),
  code: (words) => block('code', `<pre class="wp-block-code"><code>${words}</code></pre>`),
  list(items, ordered, start) {
    const at = ordered && start !== 1
    const tag = ordered ? 'ol' : 'ul'
    return block(
      'list',
      `<${tag}${at ? ` start="${start}"` : ''} class="wp-block-list">${items}</${tag}>`,
      ordered ? { ordered, ...(at && { start }) } : undefined,
    )
  },
  item: (words) => block('list-item', `<li>${words}</li>`),
  table: (rows) =>
    block(
      'table',
      `<figure class="wp-block-table"><table>${rows.replace(/ style="text-align:(\w+)"/g, ' class="has-text-align-$1" data-align="$1"')}</table></figure>`,
      {
        hasFixedLayout: false,
      },
    ),
  rule: block('separator', '<hr class="wp-block-separator has-alpha-channel-opacity"/>'),
  image: (img) => block('image', `<figure class="wp-block-image">${img}</figure>`),
  button(words, to) {
    const link = `<a class="wp-block-button__link wp-element-button" href="${to}">${words}</a>`
    const button = block('button', `<div class="wp-block-button">${link}</div>`)
    return block('buttons', `<div class="wp-block-buttons">${button}</div>`)
  },
  embed: (url) =>
    block(
      'embed',
      `<figure class="wp-block-embed"><div class="wp-block-embed__wrapper">\n${escape(url)}\n</div></figure>`,
      { url },
    ),
}

/** Where the files of a post begin, after its words. A picture in the words has nothing after its name. */
const FILES = /<!-- wp:(?:gallery|video|image \{)/

type Uploaded = { id: number; url: string; video: boolean; alt: string }
const shown = ({ id, url, video, alt }: Uploaded) =>
  video
    ? block(
        'video',
        `<figure class="wp-block-video"><video controls src="${escape(url)}"></video></figure>`,
        { id },
      )
    : block(
        'image',
        `<figure class="wp-block-image size-large"><img src="${escape(url)}" alt="${escape(alt)}" class="wp-image-${id}"/></figure>`,
        { id, sizeSlug: 'large' },
      )

/** Puts a file in the site's media library. */
async function upload(ctx: PlatformCtx, m: MediaFile, file: Blob, name: string): Promise<Uploaded> {
  const what = `WordPress upload of ${m.name}`
  try {
    const r = await api(ctx, what, 'media', {
      query: { alt_text: m.alt },
      headers: {
        'content-type': file.type || m.mime,
        // WordPress reads the name as UTF-8, which a header holds as bytes.
        'content-disposition': `attachment; filename="${Buffer.from(name.replace(/["\\]/g, '')).toString('latin1')}"`,
      },
      body: file,
    })
    const url = r.media_details?.sizes?.large?.source_url ?? r.source_url
    return { id: must(r.id, what), url: must(url, what), video: m.kind === 'video', alt: m.alt }
  } catch (e) {
    if (e instanceof ApiError && e.status === 413)
      throw new ApiError(
        `${hostOf(ctx)} takes no file as large as ${m.name}. Use a smaller one, or raise the upload limit of the website.`,
        413,
      )
    // It says so with a 500: "you are not allowed to upload this file type".
    if (e instanceof ApiError && /not allowed/.test(e.message)) throw new ApiError(e.message, 400)
    throw sentNothing(e)
  }
}

/** The hashtags a post ends with, as tags of the site. One it does not take is left out. */
async function tagIds(ctx: PlatformCtx, tags: string[]) {
  const ids: number[] = []
  for (const name of tags) {
    const res = await call(ctx, 'tags', { json: { name } })
    const r = await res.json().catch(() => null)
    const id = res.ok ? r?.id : r?.data?.term_id // there already
    if (id) ids.push(id)
    else ctx.log('WordPress tag', r?.message ?? res.status)
  }
  return ids
}

/** The categories of the website. */
async function categories(ctx: PlatformCtx) {
  const out: { id: number; name: string }[] = []
  for (let page = 1; page <= 10; page++) {
    const query = { per_page: '100', page: String(page) }
    const list: any[] = await api(ctx, 'WordPress categories', 'categories', { query })
    out.push(...list.map((x) => ({ id: x.id, name: decodeHTML(x.name) })))
    if (list.length < 100) break
  }
  return out
}

const post = (ctx: PlatformCtx, id: string) =>
  api(ctx, 'WordPress post check', `posts/${id}`, { query: { context: 'edit' } })

const sentAt = (x: { date_gmt: string }) => new Date(`${x.date_gmt}Z`)

/** The newest 100 articles of the account, those from `since`. */
async function newest(ctx: PlatformCtx, since = new Date(0)) {
  const list: any[] = await api(ctx, 'WordPress posts', 'posts', {
    query: {
      author: String((await signedIn(ctx)).id),
      after: since.toISOString(),
      context: 'edit',
      per_page: '100',
    },
  })
  return list.filter((x) => sentAt(x) >= since)
}

/** What an answer goes under. */
type Ref = { post: number; comment: number }
const commentOf = (id: string) => `comments/${id.split('/')[1]}`

export const wordpress: Platform = {
  id: 'wordpress',
  name: 'WordPress',
  short: 'wp',
  limit: 70_000,
  about: 'Publish on your own website, and answer its comments.',
  hint: 'No plugin needed. Type your website, then open its page for app passwords.',
  fields: [
    {
      key: 'site',
      label: 'Website',
      placeholder: 'example.com',
      secret: false,
      page: {
        path: 'wp-admin/authorize-application.php?app_name=Wingpost',
        label: 'Create an app password',
      },
    },
    { key: 'username', label: 'Username or email', secret: false },
    {
      key: 'appPassword',
      label: 'App password',
      placeholder: 'xxxx xxxx xxxx xxxx xxxx xxxx',
      secret: true,
    },
  ],
  guest: {
    they: 'Type your website, then open its page for app passwords. One of those can post as you, but nobody can sign in to your website with it.',
    // WordPress takes only app passwords here, but the main one would be sent.
    wrong: ({ appPassword }) =>
      /^([a-z0-9]{4}\s*){6}$/i.test(appPassword)
        ? undefined
        : 'This is not an app password: WordPress makes them with 24 letters and digits. Never paste your own password here.',
  },
  guide: () => [],
  permissions: [
    {
      id: 'app-password',
      label: 'An app password',
      why: 'Signs in without your main password. You can revoke it any time.',
      need: 'required',
    },
    {
      id: 'editor',
      label: 'The role Editor or Administrator',
      why: 'To see and approve comments that wait for approval. An Author can post, and answer the others.',
      need: 'optional',
      feature: 'inbox',
    },
  ],
  oauth: false,
  threads: false,
  firstComment: false,
  summary: true,
  covers: true,
  impressions: false,
  media: {
    maxImages: 20,
    mixed: true,
    imageTypes: ['image/jpeg', 'image/png', 'image/gif', 'image/webp'],
  },

  async test(ctx) {
    const token: WordPressToken = { api: await findApi(ctx), id: 0, moderates: false }
    ctx.token = token
    const what = 'WordPress account check'
    const me = await api(ctx, what, 'users/me', { query: { context: 'edit' } }).catch((e) => {
      if (e instanceof ApiError && e.status === 404)
        throw new SetupError(
          `${site(ctx).host} is not a WordPress site, or its REST API is turned off.`,
        )
      throw e
    })
    const can = me.capabilities ?? {}
    if (!can.publish_posts || !can.upload_files)
      throw new SetupError(
        `${me.name} may not publish on this website. Give it the role Author or Editor in WordPress, under Users.`,
      )
    token.id = must(me.id, what)
    token.moderates = !!can.moderate_comments
    ctx.saveToken(token)
    const res = await ctx.fetch(token.api)
    const about = res.ok ? await res.json().catch(() => null) : null
    const { host, pathname } = site(ctx)
    return {
      id: `${host}${pathname.replace(/\/$/, '')}/${me.id}`,
      name: decodeHTML(about?.name ?? '') || me.name,
      handle: `${host}${pathname.replace(/\/$/, '')}`,
      picture: about?.site_icon_url || undefined,
    }
  },

  category: async (ctx) => (await categories(ctx)).map((x) => x.name),

  async publish(ctx, [part], progress) {
    // Out already, though its answer was lost.
    if (progress.done[0])
      return { id: progress.done[0], url: (await post(ctx, progress.done[0])).link }
    const { title, body, tags } = articleOf(part)
    const { between, others } = placed(body, part.media)
    const photos: Photos = new Map()
    for (const m of between) photos.set(m.n!, await upload(ctx, m, m.file, fileName(m)))
    const [first] = others
    const files: Uploaded[] = []
    for (const m of others) files.push(await upload(ctx, m, m.file, fileName(m)))
    // The theme shows it at the top, and in the list of posts: the first photo, or a video's cover.
    const still = first?.kind === 'video' ? await first.still(1920) : null
    const top = still
      ? await upload(ctx, { ...first, kind: 'image' }, still, 'cover.jpg')
      : files[0]
    const featured = top && !top.video ? top.id : undefined
    const under = part.category && (await categories(ctx)).find((x) => x.name === part.category)
    const json = {
      title: escape(title),
      content: [
        article(body, STYLE, photos),
        ...files.filter((f) => f.id !== featured).map(shown),
      ].join('\n\n'),
      status: 'publish',
      featured_media: featured,
      ...(part.summary && { excerpt: escape(part.summary) }),
      tags: await tagIds(ctx, tags),
      ...(under && { categories: [under.id] }),
    }
    progress.sending(0)
    const r = await api(ctx, 'WordPress post', 'posts', { json })
    const id = String(must(r.id, 'WordPress post'))
    const lost =
      part.category && !under
        ? `Not filed under “${part.category}”: the website has no such category.`
        : undefined
    progress.created(0, id, lost)
    return { id, url: r.link }
  },

  async remove(ctx, { id }) {
    await api(ctx, 'Deleting from WordPress', `posts/${id}`, { method: 'DELETE' }).catch(gone)
  },

  async edit(ctx, { ids: [id], text }) {
    const now = await post(ctx, id)
    if (now.status === 'trash') throw new ApiError('The post was deleted in WordPress', 404)
    const { title, body, tags } = articleWords(text)
    const files = FILES.exec(now.content.raw)
    const kept = files ? [now.content.raw.slice(files.index)] : []
    return api(ctx, 'Changing the post on WordPress', `posts/${id}`, {
      json: {
        title: escape(title),
        content: [article(body, STYLE, photosIn(now.content.raw)), ...kept].join('\n\n'),
        ...(tags.length && { tags: await tagIds(ctx, tags) }),
      },
    })
  },

  async pin(ctx, id) {
    await api(ctx, 'Pinning on WordPress', `posts/${id}`, { json: { sticky: true } })
  },

  async find(ctx, { parts, since, done }) {
    const { title } = articleOf(parts[0])
    const all = (await newest(ctx, since)).map((x) => ({
      id: String(x.id),
      title: decodeHTML(x.title.raw),
    }))
    return among(all, done, (x) => x.title === title)
  },

  posts: async (ctx, since) =>
    (await newest(ctx, since)).map((x) => ({
      id: String(x.id),
      url: x.link,
      at: sentAt(x),
      // How it starts: the whole article is on the website.
      text: [decodeHTML(x.title.raw), plain(x.excerpt.rendered)].filter(Boolean).join('\n\n'),
      files: x.featured_media ? 'photo' : undefined,
    })),

  async fetchReplies(ctx, since) {
    const { id: me, moderates } = await signedIn(ctx)
    const out: RemoteReply[] = []
    for (let page = 1; page <= REPLY_PAGES; page++) {
      const list: any[] = await api(ctx, 'WordPress comments', 'comments', {
        query: {
          after: since.toISOString(),
          per_page: '100',
          page: String(page),
          // Those that wait to be approved, too.
          ...(moderates && { status: 'all', context: 'edit' }),
        },
      })
      for (const c of list) {
        const remoteId = `${c.post}/${c.id}`
        const post = {
          remoteId,
          text: plain(c.content.rendered.replace(/<br \/>\n/g, '<br>')),
          createdAt: sentAt(c),
          url: c.link,
        }
        if (c.author === me) {
          if (c.parent) out.push({ ...post, mine: true, postRemoteId: `${c.post}/${c.parent}` })
        } else if (c.type === 'comment')
          out.push({
            ...post,
            threadKey: c.parent ? `${c.post}/${c.parent}` : remoteId,
            postRemoteId: c.parent ? `${c.post}/${c.parent}` : String(c.post),
            authorName: decodeHTML(c.author_name) || 'Someone',
            replyRef: JSON.stringify({ post: c.post, comment: c.id } satisfies Ref),
            hidden: c.status === 'hold',
          })
      }
      if (list.length < 100) break
    }
    return out
  },

  async reply(ctx, ref, text) {
    const { post, comment } = JSON.parse(ref) as Ref
    const r = await api(ctx, 'WordPress reply', 'comments', {
      json: { post, parent: comment, content: escape(text) },
    })
    return { id: `${post}/${must(r.id, 'WordPress reply')}` }
  },
  removeReply: (ctx, id) =>
    api(ctx, 'Deleting a reply on WordPress', commentOf(id), {
      method: 'DELETE',
      query: { force: 'true' },
    }).catch(gone),
  hide: (ctx, { id }, on) =>
    api(ctx, on ? 'Hiding a comment on WordPress' : 'Approving a comment', commentOf(id), {
      json: { status: on ? 'hold' : 'approved' },
    }),

  async metrics(ctx, ids) {
    const out: Record<string, Metrics> = {}
    for (const id of ids) {
      const res = await call(ctx, 'comments', {
        query: { post: id, per_page: '1' },
      })
      if (!res.ok) await jsonOrThrow(res, 'WordPress comments')
      out[id] = { likes: 0, reposts: 0, replies: Number(res.headers.get('x-wp-total') ?? 0) }
    }
    return out
  },
}
