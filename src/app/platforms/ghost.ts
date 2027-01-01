import { createHmac } from 'node:crypto'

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

/** `api`: where its admin is, which can be another domain. `me`: the owner, who answers comments. */
type Token = { api: string; me: { name: string; email: string } }

const KEY = /^([0-9a-f]{24}):([0-9a-f]{64})$/

function site(ctx: PlatformCtx): URL {
  const at = siteOf(ctx.keys.site ?? '')
  if (!at) throw new SetupError('The website should look like example.com')
  return at
}

/** Says who asks, for five minutes, signed with the key: the key itself is never sent. */
function pass(ctx: PlatformCtx) {
  const [, kid, secret] = KEY.exec(ctx.keys.adminKey?.trim() ?? '') ?? []
  if (!kid)
    throw new SetupError(
      'This is not an Admin API key: it is long and has a colon in it. The one above it, the Content API key, can only read.',
    )
  const part = (x: object) => Buffer.from(JSON.stringify(x)).toString('base64url')
  const iat = Math.floor(Date.now() / 1000)
  const said = `${part({ alg: 'HS256', typ: 'JWT', kid })}.${part({ iat, exp: iat + 300, aud: '/admin/' })}`
  const by = createHmac('sha256', Buffer.from(secret, 'hex')).update(said).digest('base64url')
  return `Ghost ${said}.${by}`
}

type Init = { method?: string; query?: Record<string, string>; json?: unknown; body?: FormData }

/** Known from the last test, or from one now. */
async function signedIn(ctx: PlatformCtx): Promise<Token> {
  if (!ctx.token) await ghost.test(ctx)
  return ctx.token
}

async function api(ctx: PlatformCtx, what: string, path: string, init: Init = {}) {
  const url = new URL(`${path}/`, (await signedIn(ctx)).api)
  for (const [k, v] of Object.entries(init.query ?? {})) url.searchParams.set(k, v)
  const res = await ctx.fetch(url, {
    method: init.method ?? (init.json || init.body ? 'POST' : 'GET'),
    headers: {
      'authorization': pass(ctx),
      'accept-version': 'v5.0',
      ...(init.json ? { 'content-type': 'application/json' } : {}),
    },
    body: init.json ? JSON.stringify(init.json) : init.body,
  })
  if (res.status === 401)
    throw new AuthExpiredError(
      `${site(ctx).host} does not take this Admin API key. Copy it again from Settings › Integrations in Ghost.`,
    )
  return jsonOrThrow(res, what)
}

const gone = (e: unknown) => {
  if (!(e instanceof ApiError) || e.status !== 404) throw e
}

const card = (name: string, inner: string, more = '') =>
  `<figure class="kg-card kg-${name}-card"${more}>${inner}</figure>`

/** The words as HTML that Ghost turns into what its editor has. */
async function content(ctx: PlatformCtx, text: string, photos: Photos) {
  const embeds: string[] = []
  const style: Style = {
    paragraph: (words) => `<p>${words}</p>`,
    heading: (words, level) => `<h${level}>${words}</h${level}>`,
    quote: (words) => `<blockquote>${words}</blockquote>`,
    code: (words, language) =>
      `<pre><code${language ? ` class="language-${escape(language)}"` : ''}>${words}</code></pre>`,
    list: (items, ordered, start) =>
      ordered ? `<ol${start === 1 ? '' : ` start="${start}"`}>${items}</ol>` : `<ul>${items}</ul>`,
    item: (words) => `<li>${words}</li>`,
    table: (rows) => `<table>${rows}</table>`,
    rule: '<hr>',
    image: (img) => card('image', img),
    button: (words, to) =>
      `<div class="kg-card kg-button-card kg-align-left"><a href="${to}" class="kg-btn kg-btn-accent">${words}</a></div>`,
    embed: (url) => `<!--embed ${embeds.push(url) - 1}-->`,
  }
  const all = article(text, style, photos)
  // Its editor asks for the player of a link too. Without one it stays a link.
  const players = await Promise.all(
    embeds.map(async (url) => {
      const said = await api(ctx, 'Ghost embed', 'oembed', { query: { url, type: 'embed' } }).catch(
        (e) => ctx.log('Ghost embed', e.message),
      )
      const link = escape(url)
      return said?.html ? card('embed', said.html) : `<p><a href="${link}">${link}</a></p>`
    }),
  )
  return all.replace(/<!--embed (\d+)-->/g, (_, i) => players[i])
}

/** Tells a file of the post from a picture in its words. */
const MINE = '#file'
/** Where the files of a post begin, after its words. */
const FILES =
  /<figure class="kg-card kg-(?:image|video)-card[^>]*>\s*(?:<div[^>]*>\s*)?<(?:img|video) src="[^"]*#file"/

/** Puts a file on the site. Where it is. */
async function upload(
  ctx: PlatformCtx,
  m: MediaFile,
  file: Blob,
  name: string,
  to: 'images' | 'media',
): Promise<string> {
  const what = `Ghost upload of ${m.name}`
  const body = new FormData()
  body.append('file', new File([file], name.replace(/["\\]/g, ''), { type: file.type || m.mime }))
  try {
    const r = await api(ctx, what, `${to}/upload`, { body })
    return must(r[to]?.[0]?.url, what)
  } catch (e) {
    if (e instanceof ApiError && e.status === 413)
      throw new ApiError(
        `${site(ctx).host} takes no file as large as ${m.name}. Use a smaller one, or raise the upload limit of the website.`,
        413,
      )
    throw sentNothing(e)
  }
}

const post = async (ctx: PlatformCtx, id: string) =>
  (await api(ctx, 'Ghost post check', `posts/${id}`, { query: { formats: 'html' } })).posts[0]

/** The newsletters of the website, once it can send them. */
async function newsletters(ctx: PlatformCtx): Promise<{ name: string; slug: string }[]> {
  // Set up in its config, as Ghost's own hosting has it, or in its settings.
  const { config } = await api(ctx, 'Ghost settings', 'config')
  const has = config.mailgunIsConfigured
    ? undefined
    : (await api(ctx, 'Ghost settings', 'settings')).settings.map((x: any) => x.value && x.key)
  if (has && !['mailgun_domain', 'mailgun_api_key'].every((x) => has.includes(x)))
    throw new SetupError(
      `${site(ctx).host} cannot send newsletters yet. In Ghost, open Settings › Email newsletter › Mailgun.`,
    )
  const r = await api(ctx, 'Ghost newsletters', 'newsletters', {
    query: { filter: 'status:active', limit: '100' },
  })
  return r.newsletters
}

/** The newest 100 articles from `since`. */
async function newest(ctx: PlatformCtx, since = new Date(0)): Promise<any[]> {
  const { posts } = await api(ctx, 'Ghost posts', 'posts', {
    query: { filter: 'status:published', order: 'published_at desc', limit: '100' },
  })
  return posts.filter((x: any) => new Date(x.published_at) >= since)
}

const minutes = (s: number) =>
  `${Math.floor(s / 60)}:${String(Math.round(s) % 60).padStart(2, '0')}`

/** What an answer goes under. */
type Ref = { post: string; under: string; to: string }

export const ghost: Platform = {
  id: 'ghost',
  name: 'Ghost',
  short: 'gh',
  limit: 70_000,
  about: 'Publish on your own Ghost website, and answer its comments.',
  hint: 'Type your website, then add a custom integration named Wingpost there and copy its Admin API key.',
  fields: [
    {
      key: 'site',
      label: 'Website',
      placeholder: 'example.com',
      secret: false,
      page: { path: 'ghost/#/settings/integrations/new', label: 'Add a custom integration' },
    },
    {
      key: 'adminKey',
      label: 'Admin API key',
      placeholder: '6470…:a1b2…',
      secret: true,
    },
  ],
  guest: {
    they: 'Type your website, then add a custom integration named Wingpost there and copy its Admin API key. You can delete the integration any time.',
  },
  guide: () => [],
  permissions: [
    {
      id: 'integration',
      label: 'A custom integration',
      why: 'Its Admin API key posts for you, without your password. You can delete it any time.',
      need: 'required',
    },
  ],
  oauth: false,
  threads: false,
  firstComment: false,
  covers: true,
  visibility: { private: 'members of your website, who can sign up for free.' },
  impressions: false,
  media: {
    maxImages: 20,
    mixed: true,
    imageTypes: ['image/jpeg', 'image/png', 'image/gif', 'image/webp'],
  },

  async test(ctx) {
    pass(ctx) // a wrong one is said before anything is asked
    const home = site(ctx)
    // Where it is sent on to: to www., or to a domain of its own for the admin.
    let at = new URL('ghost/api/admin/site/', home)
    let res = await ctx.fetch(at, { redirect: 'manual' })
    for (let hop = 0; hop < 4 && res.headers.get('location'); hop++) {
      at = new URL(res.headers.get('location')!, at)
      res = await ctx.fetch(at, { redirect: 'manual' })
    }
    const about = res.ok ? (await res.json().catch(() => null))?.site : null
    if (!about) throw new SetupError(`${home.host} is not a Ghost website.`)
    const token: Token = {
      api: new URL('.', at.href.replace(/\/$/, '')).href,
      me: { name: '', email: '' },
    }
    ctx.token = token
    const { users } = await api(ctx, 'Ghost account check', 'users', {
      query: { limit: 'all', include: 'roles' },
    })
    const me = users.find((x: any) => x.roles?.some((r: any) => r.name === 'Owner')) ?? users[0]
    token.me = { name: me.name, email: me.email }
    ctx.saveToken(token)
    const handle = `${home.host}${home.pathname.replace(/\/$/, '')}`
    return {
      id: handle,
      name: about.title || handle,
      handle,
      picture: about.icon || about.logo || undefined,
    }
  },

  async publish(ctx, [part], progress) {
    // Out already, though its answer was lost.
    if (progress.done[0])
      return { id: progress.done[0], url: (await post(ctx, progress.done[0])).url }
    const { title, body, tags } = articleOf(part)
    const { between, others } = placed(body, part.media)
    const photos: Photos = new Map()
    for (const m of between)
      photos.set(m.n!, { url: await upload(ctx, m, m.file, fileName(m), 'images'), alt: m.alt })
    const [first] = others
    const files: string[] = []
    let top: string | undefined
    for (const m of others) {
      const video = m.kind === 'video'
      const url = await upload(ctx, m, m.file, fileName(m), video ? 'media' : 'images')
      const still = video ? await m.still(1920) : null
      const cover = still && (await upload(ctx, m, still, 'cover.jpg', 'images'))
      // The theme shows it at the top, and in the list of posts: the first photo, or a video's cover.
      if (m === first) top = cover ?? (video ? undefined : url)
      if (video)
        files.push(
          card(
            'video',
            `<div class="kg-video-container"><video src="${escape(url + MINE)}" width="${m.width ?? 1280}" height="${m.height ?? 720}"></video><span class="kg-video-duration">${minutes(m.seconds ?? 0)}</span></div>`,
            cover ? ` data-kg-thumbnail="${escape(cover)}"` : '',
          ),
        )
      else if (url !== top)
        files.push(card('image', `<img src="${escape(url + MINE)}" alt="${escape(m.alt)}">`))
    }
    const json = {
      title,
      html: [await content(ctx, body, photos), ...files].join('\n'),
      status: 'published',
      visibility: part.visibility === 'private' ? 'members' : 'public',
      tags,
      ...(top && { feature_image: top, feature_image_alt: first.alt.slice(0, 191) || null }),
      ...(part.original && { canonical_url: part.original }),
      ...(part.summary && { custom_excerpt: part.summary }),
    }
    let slug: string | undefined
    let lost: string | undefined
    if (part.newsletter)
      try {
        slug = (await newsletters(ctx)).find((x) => x.name === part.newsletter)?.slug
        if (!slug) lost = `Not emailed: the website has no newsletter “${part.newsletter}”.`
      } catch (e) {
        if (!(e instanceof SetupError) || e instanceof AuthExpiredError) throw e
        lost = `Not emailed: ${e.message}`
      }
    const send = (body: object, path = 'posts', init: Init = {}) =>
      api(ctx, 'Ghost post', path, { ...init, json: { posts: [body] } })
    const html = { source: 'html' }
    let r
    if (slug) {
      // It only emails what was a draft before.
      const draft = await send({ ...json, status: 'draft' }, 'posts', { query: html }).catch(
        (e) => {
          throw sentNothing(e)
        },
      )
      const { id, updated_at } = draft.posts[0]
      progress.sending(0)
      r = await send({ status: 'published', updated_at }, `posts/${id}`, {
        method: 'PUT',
        query: { newsletter: slug, email_segment: 'all' },
      }).catch(async (e) => {
        // Refused: the next try makes a new one.
        if (e instanceof ApiError && e.status < 500)
          await ghost.remove!(ctx, { id } as any).catch((x) => ctx.log('Ghost draft', x.message))
        throw e
      })
    } else {
      progress.sending(0)
      r = await send(json, 'posts', { query: html })
    }
    const id = must(r.posts?.[0]?.id, 'Ghost post')
    progress.created(0, id, lost)
    return { id, url: r.posts[0].url }
  },

  original: true,
  summary: true,
  newsletter: async (ctx) => (await newsletters(ctx)).map((x) => x.name),
  async takenBack(ctx, id) {
    const { posts } = await api(ctx, 'Ghost post check', `posts/${id}`, {
      query: { include: 'email' },
    })
    const { email } = posts[0]
    if (email?.status === 'failed')
      return `The email to your subscribers did not go out: ${email.error} Open the article in Ghost to send it again.`
    return !email || email.status === 'submitted' ? null : undefined
  },

  async remove(ctx, { id }) {
    await api(ctx, 'Deleting from Ghost', `posts/${id}`, { method: 'DELETE' }).catch(gone)
  },

  async edit(ctx, { ids: [id], text }) {
    const now = await post(ctx, id)
    const { title, body, tags } = articleWords(text)
    const files = FILES.exec(now.html ?? '')
    const json = {
      title,
      html: [
        await content(ctx, body, photosIn(now.html ?? '')),
        ...(files ? [now.html.slice(files.index)] : []),
      ].join('\n'),
      ...(tags.length && { tags }),
      // It takes no change to what someone else changed meanwhile.
      updated_at: now.updated_at,
    }
    return api(ctx, 'Changing the post on Ghost', `posts/${id}`, {
      method: 'PUT',
      query: { source: 'html' },
      json: { posts: [json] },
    })
  },

  async find(ctx, { parts, since, done }) {
    const { title } = articleOf(parts[0])
    return among(await newest(ctx, since), done, (x) => x.title === title)
  },

  posts: async (ctx, since) =>
    (await newest(ctx, since)).map((x) => ({
      id: x.id,
      url: x.url,
      at: new Date(x.published_at),
      // How it starts: the whole article is on the website.
      text: [x.title, x.excerpt?.trim().replace(/\n{3,}/g, '\n\n')].filter(Boolean).join('\n\n'),
      files: x.feature_image ? 'photo' : undefined,
    })),

  async fetchReplies(ctx, since) {
    const { me } = await signedIn(ctx)
    const out: RemoteReply[] = []
    for (let page = 1; page <= REPLY_PAGES; page++) {
      const { comments, meta } = await api(ctx, 'Ghost comments', 'comments', {
        query: { limit: '100', page: String(page) },
      }).catch((e) => {
        // An older Ghost does not let an integration read them.
        if (e instanceof ApiError && [403, 404].includes(e.status)) return { comments: [] }
        throw e
      })
      for (const c of comments) {
        const createdAt = new Date(c.created_at)
        if (createdAt < since) return out
        if (!c.post) continue
        const about = {
          remoteId: c.id,
          text: plain(c.html ?? ''),
          createdAt,
          url: `${c.post.url}#ghost-comments-${c.id}`,
          postRemoteId: c.parent_id ?? c.post.id,
        }
        if (c.member?.email === me.email) {
          if (c.parent_id) out.push({ ...about, mine: true })
        } else
          out.push({
            ...about,
            threadKey: c.parent_id ?? c.id,
            authorName: c.member?.name || 'Someone',
            replyRef: JSON.stringify({
              post: c.post.id,
              under: c.parent_id ?? c.id,
              to: c.id,
            } satisfies Ref),
            hidden: c.status === 'hidden',
          })
      }
      if (!meta?.pagination.next) break
    }
    return out
  },

  async reply(ctx, ref, text) {
    const { post, under, to } = JSON.parse(ref) as Ref
    const { me } = await signedIn(ctx)
    // Only members of the site write comments, so the owner becomes one, as by signing up there.
    const who = { query: { filter: `email:'${me.email.replaceAll("'", "\\'")}'` } }
    const found = await api(ctx, 'Ghost members', 'members', who)
    const { members } = found.members.length
      ? found
      : await api(ctx, 'Ghost member', 'members', {
          // Without the newsletters, which every new member gets.
          json: { members: [{ ...me, newsletters: [] }] },
        })
    const r = await api(ctx, 'Ghost reply', 'comments', {
      json: {
        comments: [
          {
            post_id: post,
            parent_id: under,
            ...(to !== under && { in_reply_to_id: to }),
            member_id: members[0].id,
            html: `<p>${escape(text).replace(/\n/g, '<br>')}</p>`,
          },
        ],
      },
    })
    return { id: must(r.comments?.[0]?.id, 'Ghost reply') }
  },
  removeReply: (ctx, id) => setStatus(ctx, 'Deleting a reply on Ghost', id, 'deleted').catch(gone),
  hide: (ctx, { id }, on) =>
    setStatus(ctx, 'Hiding a comment on Ghost', id, on ? 'hidden' : 'published'),

  async metrics(ctx, ids) {
    const out: Record<string, Metrics> = {}
    for (const id of ids) {
      const r = await api(ctx, 'Ghost comments', 'comments', {
        query: { filter: `post_id:'${id}'`, limit: '1' },
      }).catch((e) => {
        if (e instanceof ApiError && [403, 404].includes(e.status)) return null
        throw e
      })
      out[id] = { likes: 0, reposts: 0, replies: r?.meta.pagination.total ?? 0 }
    }
    return out
  },
}

const setStatus = (ctx: PlatformCtx, what: string, id: string, status: string) =>
  api(ctx, what, `comments/${id}`, { method: 'PUT', json: { comments: [{ id, status }] } })
