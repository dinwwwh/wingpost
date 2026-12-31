import { decodeHTML } from 'entities/decode'

import { styled } from '../markdown'
import { articleWords, LINK_RE } from './count'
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
  type PublishPart,
  type RemoteReply,
  REPLY_PAGES,
  sentNothing,
  SetupError,
} from './types'

/** `api`: where the site says its API is. `moderates`: may see and approve comments that wait. */
type Token = { api: string; id: number; moderates: boolean }

/**
 * The site as typed: a blog may be in a folder of it. Always with https, without which WordPress
 * takes no app password.
 */
function site(ctx: PlatformCtx): URL {
  const typed = (ctx.keys.site ?? '').trim().replace(/^https?:\/\//i, '')
  const u = URL.parse(`https://${typed}`)
  if (!u?.hostname.includes('.')) throw new SetupError('The website should look like example.com')
  return new URL(u.pathname.replace(/\/(wp-(admin|login)\b.*)?$/, '/'), u)
}

/** Asks the site where its API is: its home page says so in a header, unless a cache drops it. */
async function findApi(ctx: PlatformCtx) {
  const home = site(ctx)
  const res = await ctx.fetch(home)
  void res.body?.cancel()
  const said = /<(https:\/\/[^>]+)>;\s*rel="https:\/\/api\.w\.org\/"/.exec(
    res.headers.get('link') ?? '',
  )?.[1]
  return said ?? new URL('wp-json/', home.href.replace(/\/?$/, '/')).href
}

/** An address of the API. Without pretty links it is a parameter: /?rest_route=/wp/v2/posts */
function at(api: string, path: string, query: Record<string, string> = {}) {
  const url = new URL(api)
  const route = url.searchParams.get('rest_route')
  if (route === null) url.pathname = `${url.pathname.replace(/\/$/, '')}/wp/v2/${path}`
  else url.searchParams.set('rest_route', `/wp/v2/${path}`)
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v)
  return url
}

/** Known from the last test, or from one now. */
async function signedIn(ctx: PlatformCtx): Promise<Token> {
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
  const { api } = await signedIn(ctx)
  // As WordPress shows it, in groups of four.
  const key = `${ctx.keys.username.trim()}:${ctx.keys.appPassword.replace(/\s/g, '')}`
  return ctx.fetch(at(api, path, init.query), {
    method: init.method ?? (init.json || init.body ? 'POST' : 'GET'),
    headers: {
      authorization: `Basic ${Buffer.from(key).toString('base64')}`,
      ...(init.json ? { 'content-type': 'application/json' } : {}),
      ...init.headers,
    },
    body: init.json ? JSON.stringify(init.json) : init.body,
  })
}

async function api(ctx: PlatformCtx, what: string, path: string, init?: Init) {
  const res = await call(ctx, path, init)
  if (res.status === 401)
    throw new AuthExpiredError(
      `${site(ctx).host} does not take this username and app password. If both are right, its server or a security plugin holds the password back.`,
    )
  return jsonOrThrow(res, what)
}

const gone = (e: unknown) => {
  // 410: in the bin already.
  if (!(e instanceof ApiError) || ![404, 410].includes(e.status)) throw e
}

/** As text in HTML. A [ would start a shortcode, such as [gallery]. */
const escape = (text: string) => Bun.escapeHTML(text).replaceAll('[', '&#91;')

/** The words of one paragraph as HTML, their lines and marks kept. */
function html(typed: string) {
  const { text, styles } = styled(typed)
  const links = text.matchAll(LINK_RE).map((m) => ({
    is: 'link' as const,
    at: m.index,
    length: m[0].length,
    to: m[0],
  }))
  const inside = (at: number) =>
    styles.some((s) => /link|code/.test(s.is) && s.at <= at && at < s.at + s.length)
  const all = [...styles, ...links.filter((l) => !inside(l.at))]
  const cuts = [0, text.length, ...all.flatMap((s) => [s.at, s.at + s.length])]
  const ends = [...new Set(cuts)].toSorted((a, b) => a - b)
  let out = ''
  for (const [i, from] of ends.slice(0, -1).entries()) {
    const on = all.filter((s) => s.at <= from && from < s.at + s.length)
    const is = (x: string) => on.some((s) => s.is === x)
    let words = escape(text.slice(from, ends[i + 1])).replace(/\n/g, '<br>')
    if (is('code')) words = `<code>${words}</code>`
    if (is('italic')) words = `<em>${words}</em>`
    if (is('bold')) words = `<strong>${words}</strong>`
    const to = on.find((s) => s.is === 'link')?.to
    out += to ? `<a href="${escape(to)}">${words}</a>` : words
  }
  return out
}

/** A block as WordPress's editor writes it, so that it can be changed there like any other. */
function block(name: string, inner: string, is?: object) {
  // It stands in a comment, which "--" could end.
  const about = is ? ` ${JSON.stringify(is).replaceAll('--', '\\u002d\\u002d')}` : ''
  return `<!-- wp:${name}${about} -->\n${inner}\n<!-- /wp:${name} -->`
}
const paragraph = (text: string) => block('paragraph', `<p>${html(text)}</p>`)

/** The parts of a text that are more than a paragraph: how each starts, and what it is there. */
const KINDS: [RegExp, (lines: string, m: RegExpExecArray) => string][] = [
  [
    /^```(?:[\w+-]*\n)?((?:(?!```)[^])+?)\n?```$/m,
    (_, [, code]) => block('code', `<pre class="wp-block-code"><code>${escape(code)}</code></pre>`),
  ],
  [
    /^(#{1,6}) +(\S.*)$/m,
    (_, [, marks, words]) => {
      // The title of the page is the only one of the first level.
      const level = Math.max(marks.length, 2)
      const tag = `<h${level} class="wp-block-heading">${html(words)}</h${level}>`
      return block('heading', tag, level > 2 ? { level } : undefined)
    },
  ],
  [
    /^> .*(?:\n>(?: .*)?)*$/m,
    (lines) =>
      block(
        'quote',
        `<blockquote class="wp-block-quote">${paragraph(lines.replace(/^> ?/gm, ''))}</blockquote>`,
      ),
  ],
  [/^[-*•] +\S.*(?:\n[-*•] +\S.*)+$/m, (lines) => list(lines, 'ul')],
  [/^1[.)] +\S.*(?:\n\d+[.)] +\S.*)+$/m, (lines) => list(lines, 'ol')],
  [
    /^\[\[([^[\]\n]+)\]\]\((https?:\/\/[^\s()]+)\)$/m,
    (_, [, words, to]) => {
      const link = `<a class="wp-block-button__link wp-element-button" href="${escape(to)}">${html(words)}</a>`
      const button = block('button', `<div class="wp-block-button">${link}</div>`)
      return block('buttons', `<div class="wp-block-buttons">${button}</div>`)
    },
  ],
  // By its link alone, WordPress shows a video, song or post of these places.
  [
    /^https:\/\/(?:(?:www|m)\.)?(?:youtube\.com\/(?:watch|shorts|live|playlist)|youtu\.be\/|vimeo\.com\/|soundcloud\.com\/|tiktok\.com\/@|bsky\.app\/profile\/\S+\/post\/|open\.spotify\.com\/)\S+$/m,
    (url) =>
      block(
        'embed',
        `<figure class="wp-block-embed"><div class="wp-block-embed__wrapper">\n${escape(url)}\n</div></figure>`,
        { url },
      ),
  ],
]
const list = (lines: string, tag: 'ul' | 'ol') =>
  block(
    'list',
    `<${tag} class="wp-block-list">${lines
      .split('\n')
      .map((x) => block('list-item', `<li>${html(x.replace(/^(?:[-*•]|\d+[.)]) +/, ''))}</li>`))
      .join('\n')}</${tag}>`,
    tag === 'ol' ? { ordered: true } : undefined,
  )

/** The words of a post as blocks. */
export function blocks(text: string): string[] {
  const out: string[] = []
  const words = (part: string) =>
    out.push(...part.split(/\n\s*\n/).flatMap((p) => (p.trim() ? paragraph(p.trim()) : [])))
  const all = KINDS.flatMap(([re, make]) =>
    text
      .matchAll(new RegExp(re, 'gm'))
      .map((m) => ({ m, make }))
      .toArray(),
  )
  let end = 0
  for (const { m, make } of all.toSorted((a, b) => a.m.index - b.m.index)) {
    if (m.index < end) continue // in the one before, such as a list in code
    words(text.slice(end, m.index))
    out.push(make(m[0], m))
    end = m.index + m[0].length
  }
  words(text.slice(end))
  return out
}

/** Where the files of a post begin, after its words. */
const FILES = /<!-- wp:(?:image|gallery|video)\b/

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
        `${site(ctx).host} takes no file as large as ${m.name}. Use a smaller one, or raise the upload limit of the website.`,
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

const wordsOf = ({ text, media }: Pick<PublishPart, 'text' | 'media'>) =>
  articleWords(text || media[0].alt || media[0].name.replace(/\.\w+$/, ''))

const post = (ctx: PlatformCtx, id: string) =>
  api(ctx, 'WordPress post check', `posts/${id}`, { query: { context: 'edit' } })

const sentAt = (x: { date_gmt: string }) => new Date(`${x.date_gmt}Z`)

/** What an answer goes under. */
type Ref = { post: number; comment: number }
const commentOf = (id: string) => `comments/${id.split('/')[1]}`

export const wordpress: Platform = {
  id: 'wordpress',
  name: 'WordPress',
  short: 'wp',
  limit: 70_000,
  about: 'Publish on your own website, and answer its comments.',
  hint: 'No plugin needed. Create an app password in your WordPress profile.',
  fields: [
    { key: 'site', label: 'Website', placeholder: 'example.com', secret: false },
    { key: 'username', label: 'Username or email', secret: false },
    {
      key: 'appPassword',
      label: 'App password',
      placeholder: 'xxxx xxxx xxxx xxxx xxxx xxxx',
      secret: true,
    },
  ],
  guest: {
    they: 'On your website, sign in to WordPress, open Users, then Profile, and add an application password named Wingpost. It can post as you, but nobody can sign in to your website with it.',
    // WordPress takes only app passwords here, but the main one would be sent.
    wrong: ({ appPassword }) =>
      /^([a-z0-9]{4}\s*){6}$/i.test(appPassword)
        ? undefined
        : 'This is not an app password: WordPress makes them with 24 letters and digits. Never paste your own password here.',
  },
  guide: () => [
    {
      title: 'Create an app password',
      text: 'Sign in to your website as an Author, Editor or Administrator. Open Users, then Profile, and scroll to Application Passwords. Name it:',
      copy: { label: 'Name', value: 'Wingpost' },
      perms: true,
    },
    {
      title: 'Copy it once',
      text: 'WordPress shows it only once. Paste it with your username under Paste your keys. If you do not see Application Passwords, the site has no https, or a security plugin turned them off.',
    },
  ],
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
  covers: true,
  impressions: false,
  media: {
    maxImages: 20,
    mixed: true,
    imageTypes: ['image/jpeg', 'image/png', 'image/gif', 'image/webp'],
  },

  async test(ctx) {
    const token: Token = { api: await findApi(ctx), id: 0, moderates: false }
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
    const { title, body, tags } = wordsOf(part)
    const [first] = part.media
    const files: Uploaded[] = []
    for (const m of part.media) files.push(await upload(ctx, m, m.file, fileName(m)))
    // The theme shows it at the top, and in the list of posts: the first photo, or a video's cover.
    const still = first?.kind === 'video' ? await first.still(1920) : null
    const top = still
      ? await upload(ctx, { ...first, kind: 'image' }, still, 'cover.jpg')
      : files[0]
    const featured = top && !top.video ? top.id : undefined
    const under = part.category && (await categories(ctx)).find((x) => x.name === part.category)
    const json = {
      title: escape(title),
      content: [...blocks(body), ...files.filter((f) => f.id !== featured).map(shown)].join('\n\n'),
      status: 'publish',
      featured_media: featured,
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
        content: [...blocks(body), ...kept].join('\n\n'),
        ...(tags.length && { tags: await tagIds(ctx, tags) }),
      },
    })
  },

  async pin(ctx, id) {
    await api(ctx, 'Pinning on WordPress', `posts/${id}`, { json: { sticky: true } })
  },

  async find(ctx, { parts, since, done }) {
    const { title } = wordsOf(parts[0])
    const list: any[] = await api(ctx, 'WordPress posts', 'posts', {
      query: {
        author: String((await signedIn(ctx)).id),
        after: since.toISOString(),
        context: 'edit',
        per_page: '100',
      },
    })
    const all = list
      .filter((x) => sentAt(x) >= since)
      .map((x) => ({ id: String(x.id), title: decodeHTML(x.title.raw) }))
    return among(all, done, (x) => x.title === title)
  },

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
