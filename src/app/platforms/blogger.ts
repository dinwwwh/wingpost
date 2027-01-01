import { placed } from '../photo-places'
import { article, articleOf, escape, type Photos, photosIn, type Style } from './article'
import { articleWords, cut } from './count'
import {
  asGoogle,
  freshGoogle,
  GOOGLE_GUEST,
  GOOGLE_KEYS,
  GOOGLE_STUCK,
  googleApp,
  googleSignedIn,
  googleSignIn,
  type GoogleToken,
  googleToken,
} from './google-sign-in'
import { plain } from './mastodon'
import {
  type Account,
  among,
  ApiError,
  fewAtATime,
  jsonOrThrow,
  type Metrics,
  must,
  peekJson,
  type Platform,
  type PlatformCtx,
  type RemoteReply,
  REPLY_PAGES,
  SetupError,
} from './types'

const API = 'https://blogger.googleapis.com/v3/'

/** `admin`: may see the comments that wait for approval. */
type Blog = { id: string; name: string; url: string; admin: boolean }
/** `me`: whose comments are the person's own. `blog`: where posts go. */
type Token = GoogleToken & { me?: string; blog?: Blog; blogs?: Blog[] }
const tokenOf = (ctx: PlatformCtx) => googleToken(ctx) as Token

type Init = { method?: string; query?: Record<string, string | string[]>; json?: unknown }
async function api(ctx: PlatformCtx, what: string, path: string, init: Init = {}) {
  const url = new URL(path, API)
  for (const [k, v] of Object.entries(init.query ?? {}))
    for (const x of [v].flat()) url.searchParams.append(k, x)
  const res = await asGoogle(ctx, url.href, {
    method: init.method ?? (init.json ? 'POST' : 'GET'),
    headers: init.json ? { 'content-type': 'application/json' } : undefined,
    body: init.json ? JSON.stringify(init.json) : undefined,
  })
  const reason = res.ok ? '' : ((await peekJson(res)).error?.errors?.[0]?.reason ?? '')
  const busy = /quota|limit/i.test(reason)
  return jsonOrThrow(res, what, busy ? 60_000 : 0).catch((e) => {
    throw busy ? Object.assign(e as Error, { retryable: true }) : e
  })
}
/** A call about the blog posts go to. */
const on = (ctx: PlatformCtx, what: string, path: string, init?: Init) =>
  api(ctx, what, `blogs/${must(tokenOf(ctx).blog?.id, 'Blogger account check')}/${path}`, init)

const gone = (e: unknown) => {
  if (!(e instanceof ApiError) || e.status !== 404) throw e
}

/** Google names its own addresses without https. */
const linkOf = (url: string) => url.replace(/^http:(?=\/\/[\w-]+\.blogspot\.)/, 'https:')

/** Posts go to this blog from now on, or to the one they went to. */
async function use(ctx: PlatformCtx, id?: string): Promise<Account> {
  const what = 'Blogger account check'
  const { items = [], blogUserInfos: may = [] } = await api(ctx, what, 'users/self/blogs', {
    query: { fetchUserInfo: 'true', role: ['ADMIN', 'AUTHOR'] },
  })
  const blogs = items.map((b: any): Blog => ({
    id: b.id,
    name: b.name,
    url: linkOf(b.url),
    admin: !!may.find((x: any) => x.blog_user_info?.blogId === b.id)?.blog_user_info.hasAdminAccess,
  })) as Blog[]
  if (!blogs.length)
    throw new SetupError(
      'This Google account has no blog. Create one at blogger.com, or pick another account.',
    )
  const old = id ?? tokenOf(ctx).blog?.id
  const blog = old ? blogs.find((b) => b.id === old) : blogs[0]
  if (!blog) throw new SetupError('This Google account can no longer post to this blog.')
  const me = tokenOf(ctx).me ?? (await api(ctx, what, 'users/self')).id
  ctx.saveToken((ctx.token = { ...tokenOf(ctx), me, blog, blogs }))
  return { id: blog.id, name: blog.name, handle: new URL(blog.url).host }
}

const STYLE: Style = {
  paragraph: (words) => `<p>${words}</p>`,
  heading: (words, level) => `<h${level}>${words}</h${level}>`,
  quote: (words) => `<blockquote>${words}</blockquote>`,
  code: (words) => `<pre><code>${words}</code></pre>`,
  list: (items, ordered, start) =>
    ordered ? `<ol${start === 1 ? '' : ` start="${start}"`}>${items}</ol>` : `<ul>${items}</ul>`,
  item: (words) => `<li>${words}</li>`,
  table: (rows) => `<table border="1" cellpadding="6">${rows}</table>`,
  rule: '<hr>',
  image: (img) => shown(img),
  button: (words, to) =>
    `<p><a href="${to}" style="background: #222; border-radius: 4px; color: #fff; display: inline-block; padding: 10px 18px; text-decoration: none;">${words}</a></p>`,
  embed(url) {
    const link = escape(url)
    const id = /(?:[?&]v=|youtu\.be\/|\/shorts\/|\/live\/)([\w-]{11})(?![\w-])/.exec(url)?.[1]
    return id
      ? `<p><iframe src="https://www.youtube.com/embed/${id}" width="560" height="315" frameborder="0" allowfullscreen></iframe></p>`
      : `<p><a href="${link}">${link}</a></p>`
  },
}
/** A picture as Blogger's own editor puts it. */
const shown = (img: string) =>
  `<div class="separator" style="clear: both; text-align: center;">${img}</div>`

/** The words as HTML. A blog can be set to show each new line, so there are none but in code. */
const content = (text: string, photos: Photos) =>
  article(text, STYLE, photos)
    .split(/(<pre>[^]*?<\/pre>)/)
    .map((x, i) => (i % 2 ? x : x.replaceAll('\n', '')))
    .join('')

/** The photos of the post, which are shown from here: the first on top, the others after the words. */
const PHOTO =
  '<div class="separator"[^>]*>\\s*<img [^>]*src="[^"]+/media/[^"]+[?;]sig=(?:(?!photo=)[^"])*"[^>]*>\\s*</div>'
const TOP = new RegExp(`^\\s*${PHOTO}`)
const REST = new RegExp(`(?:\\s*${PHOTO})+\\s*$`)

/** Its labels: up to 20, with 200 characters in all. */
function labelsOf(tags: string[]) {
  let room = 200
  return tags.slice(0, 20).filter((t) => (room -= t.length + 1) >= 0)
}

/** The newest articles from `since`. */
async function newest(ctx: PlatformCtx, since = new Date(0), more: Record<string, string> = {}) {
  const { items = [] } = await on(ctx, 'Blogger posts', 'posts', {
    query: {
      startDate: since.toISOString(),
      status: 'LIVE',
      maxResults: '100',
      fetchBodies: 'false',
      ...more,
    },
  })
  return (items as any[]).filter((x) => new Date(x.published) >= since)
}

/** A comment is only known together with its post. */
const commentAt = (id: string) => {
  const [post, comment] = id.split('/')
  return `posts/${post}/comments/${comment}`
}

export const blogger: Platform = {
  id: 'blogger',
  name: 'Blogger',
  short: 'bl',
  limit: 70_000,
  about: 'Publish articles on your blog at Blogger (blogspot.com).',
  hint: 'Uses your own free app at Google, made in about 10 minutes. The one you made for YouTube works too.',
  guest: GOOGLE_GUEST,
  stuck: GOOGLE_STUCK,
  fields: GOOGLE_KEYS,
  permissions: [
    {
      id: 'blogger',
      label: 'Manage your Blogger account',
      why: 'Publish, change and delete articles, and read their comments.',
      need: 'required',
    },
  ],
  guide: ({ callbackUrl }) => [
    {
      title: 'Turn on the Blogger API',
      text: 'Open Google Cloud with any Google account. Create a project if it asks for one, or use the one of your YouTube channel, then press Enable. It is free.',
      link: {
        href: 'https://console.cloud.google.com/apis/library/blogger.googleapis.com',
        label: 'Open Google Cloud',
      },
    },
    ...googleApp(callbackUrl),
    {
      title: 'Connect',
      text: 'Pick the account your blog is on. Google says it has not verified the app: it is your own, so press Advanced, then Go to Wingpost, and continue. More than one blog? Pick the one to post to, and add another account for each of the others.',
      perms: true,
    },
  ],
  oauth: true,
  httpsCallback: 'but on localhost',
  threads: false,
  firstComment: false,
  impressions: false,
  media: {
    maxImages: 20,
    noVideo:
      'takes no videos from apps. Put a YouTube link on a line of its own: it becomes a player.',
    byUrl: 'lasting',
    jpeg: true,
  },

  granted: (ctx) => (ctx.token as Token | undefined)?.scopes,
  authorize: googleSignIn,
  async callback(ctx, params, redirectUri) {
    // The blog it posted to, when this account still has it.
    const { blog } = (ctx.token as Token | undefined) ?? {}
    await googleSignedIn(
      ctx,
      params,
      redirectUri,
      'blogger',
      'Google did not let Wingpost use your blog. Connect again and tick the permission.',
    )
    if (blog) ctx.token = { ...tokenOf(ctx), blog }
    return use(ctx)
  },
  renew: freshGoogle,

  test: (ctx) => use(ctx),
  choices(ctx) {
    const { blogs: all = [] } = (ctx.token as Token | undefined) ?? {}
    return all.length > 1
      ? all.map((b) => ({ id: b.id, name: `${b.name} (${new URL(b.url).host})` }))
      : []
  },
  choose: (ctx, id) => use(ctx, id),

  async publish(ctx, [part], progress) {
    // Out already, though its answer was lost.
    if (progress.done[0]) {
      const one = await on(ctx, 'Blogger post check', `posts/${progress.done[0]}`, {
        query: { fetchBody: 'false' },
      })
      return { id: one.id, url: linkOf(one.url) }
    }
    const { title, body, tags } = articleOf(part)
    const { between, others } = placed(body, part.media)
    const photos: Photos = new Map()
    for (const m of between) photos.set(m.n!, { url: await m.publicUrl(2000, true), alt: m.alt })
    const [top = '', ...rest] = (await Promise.all(others.map((m) => m.publicUrl(2000, true)))).map(
      (url, i) => shown(`<img src="${escape(url)}" alt="${escape(others[i].alt)}">`),
    )
    progress.sending(0)
    const r = await on(ctx, 'Blogger article', 'posts', {
      query: { fetchBody: 'false' },
      json: { title, content: top + content(body, photos) + rest.join(''), labels: labelsOf(tags) },
    })
    const id: string = must(r.id, 'Blogger article')
    progress.created(0, id)
    return { id, url: linkOf(r.url) }
  },

  async find(ctx, { parts, since, done }) {
    const { title } = articleOf(parts[0])
    return among(await newest(ctx, since), done, (x) => x.title === title)
  },

  async edit(ctx, { ids: [id], text }) {
    const now = await on(ctx, 'Blogger article check', `posts/${id}`)
    const { title, body, tags } = articleWords(text)
    const top = TOP.exec(now.content)?.[0] ?? ''
    const rest = REST.exec(now.content.slice(top.length))?.[0] ?? ''
    return on(ctx, 'Changing the article on Blogger', `posts/${id}`, {
      method: 'PATCH',
      query: { fetchBody: 'false' },
      json: {
        title,
        content: top + content(body, photosIn(now.content)) + rest,
        ...(tags.length && { labels: labelsOf(tags) }),
      },
    })
  },

  async remove(ctx, { id }) {
    await on(ctx, 'Deleting from Blogger', `posts/${id}`, {
      method: 'DELETE',
      query: { useTrash: 'true' },
    }).catch(gone)
  },

  posts: async (ctx, since) =>
    (await newest(ctx, since, { fetchBodies: 'true', fetchImages: 'true', maxResults: '50' })).map(
      (x) => ({
        id: x.id,
        url: linkOf(x.url),
        at: new Date(x.published),
        // How it starts: the whole article is on the blog.
        text: [x.title, cut(plain(x.content ?? '').trim(), 300)].filter(Boolean).join('\n\n'),
        files: x.images?.length ? 'photo' : undefined,
      }),
    ),

  async fetchReplies(ctx, since) {
    const { me, blog } = tokenOf(ctx)
    const out: RemoteReply[] = []
    let links: Map<string, string> | undefined
    let pageToken = ''
    for (let page = 0; page < REPLY_PAGES; page++) {
      const { items = [], nextPageToken } = await on(ctx, 'Blogger comments', 'comments', {
        query: {
          startDate: since.toISOString(),
          fetchBodies: 'true',
          maxResults: '100',
          // Those that wait to be approved, too.
          ...(blog?.admin && { status: ['LIVE', 'PENDING'] }),
          ...(pageToken && { pageToken }),
        },
      })
      // A comment does not say where it is.
      if (items.length) links ??= new Map((await newest(ctx)).map((x) => [x.id, linkOf(x.url)]))
      for (const c of items) {
        const post = c.post.id
        const under = c.inReplyTo?.id && `${post}/${c.inReplyTo.id}`
        const about = {
          remoteId: `${post}/${c.id}`,
          text: plain(c.content ?? ''),
          createdAt: new Date(c.published),
          postRemoteId: under ?? post,
          url: links?.has(post) ? `${links.get(post)}#c${c.id}` : undefined,
        }
        if (c.author?.id !== me)
          out.push({
            ...about,
            threadKey: under ?? about.remoteId,
            authorName: c.author?.displayName || 'Someone',
            hidden: c.status === 'PENDING',
          })
        else if (under) out.push({ ...about, mine: true })
      }
      if (!nextPageToken) break
      pageToken = nextPageToken
    }
    return out
  },
  hide: (ctx, { id }, hidden) =>
    on(
      ctx,
      hidden ? 'Hiding a comment on Blogger' : 'Approving a comment',
      // What is no spam shows, also one that waited.
      `${commentAt(id)}/${hidden ? 'spam' : 'approve'}`,
      { method: 'POST' },
    ),

  async metrics(ctx, ids) {
    const out: Record<string, Metrics> = {}
    await fewAtATime(ids, async (id) => {
      const x = await on(ctx, 'Blogger numbers', `posts/${id}`, {
        query: { fetchBody: 'false' },
      }).catch(gone)
      if (x)
        out[id] = {
          impressions: 0,
          likes: 0,
          reposts: 0,
          replies: Number(x.replies?.totalItems) || 0,
        }
    })
    return out
  },
}
