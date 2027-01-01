import { BRAND } from '../../brand'
import { styled } from '../markdown'
import { LINK_RE, tumblrWords } from './count'
import {
  type Account,
  among,
  ApiError,
  AuthExpiredError,
  fewAtATime,
  type FileThere,
  jsonOrThrow,
  type MediaFile,
  type Metrics,
  must,
  named,
  type OnAccount,
  peekJson,
  pickMedia,
  type Platform,
  type PlatformCtx,
  refuseWrongApp,
  type RemoteReply,
  renewOnce,
  REPLY_PAGES,
  sentNothing,
  SetupError,
  signInRefused,
  tagOf,
} from './types'

const API = 'https://api.tumblr.com/v2'
const KEYS = 'OAuth Consumer Key or Secret Key. Copy both again from tumblr.com/oauth/apps.'

type Blog = { id: string; name: string; title: string; followers?: number }
type Token = {
  token: string
  /** Good for one renewal, which brings the next one. */
  refresh: string
  /** When `token` runs out: 42 minutes after it was made. */
  exp: number
  /** The app it belongs to. */
  clientId: string
  /** The blog it posts to, and all of them. */
  blog?: Blog
  blogs?: Blog[]
}

const appOf = ({ keys }: PlatformCtx) => {
  if (!keys.clientId || !keys.clientSecret)
    throw new SetupError('Add the OAuth Consumer Key and the Secret Key')
  return { client_id: keys.clientId.trim(), client_secret: keys.clientSecret.trim() }
}
const tokenOf = (ctx: PlatformCtx): Token => {
  const t = ctx.token as Token | undefined
  if (!t?.token) throw new SetupError('Connect your Tumblr account first')
  if (t.clientId !== appOf(ctx).client_id)
    throw new AuthExpiredError('This sign-in belongs to another Tumblr app. Reconnect Tumblr.')
  return t
}
const blogOf = (ctx: PlatformCtx) => {
  const { blog } = tokenOf(ctx)
  if (!blog) throw new SetupError('Test the channel first, so its blog is found.')
  return blog
}

const askToken = (ctx: PlatformCtx, form: Record<string, string>) =>
  ctx.fetch(`${API}/oauth2/token`, {
    method: 'POST',
    body: new URLSearchParams({ ...form, ...appOf(ctx) }),
  })

/** Asks for tokens, with a code from the sign-in page or the last refresh token. */
async function getToken(ctx: PlatformCtx, what: string, form: Record<string, string>) {
  const res = await askToken(ctx, form)
  if ([400, 401].includes(res.status)) {
    const keys = JSON.stringify(await peekJson(res)).includes('invalid_client')
    throw new AuthExpiredError(
      keys
        ? `${what} failed: Tumblr refused the ${KEYS}`
        : form.refresh_token
          ? `Tumblr signed ${BRAND.name} out. Reconnect Tumblr.`
          : 'The sign-in at Tumblr did not go through. Connect once more.',
    )
  }
  const r = await jsonOrThrow(res, what)
  return {
    token: must<string>(r.access_token, what),
    refresh: must<string>(r.refresh_token, what),
    exp: Date.now() + Number(r.expires_in ?? 2520) * 1000,
    clientId: appOf(ctx).client_id,
  } satisfies Token
}
const renew = (ctx: PlatformCtx, old: Token): Promise<Token> =>
  renewOnce(ctx, old, () =>
    getToken(ctx, 'Tumblr sign-in renewal', {
      grant_type: 'refresh_token',
      refresh_token: old.refresh,
    }),
  )

/** What Tumblr names by a number only. */
const SAYS: Record<number, string> = {
  8004: 'Tumblr takes no more photos or videos from you today.',
  8005: 'Tumblr cannot use one of the files.',
  8010: 'Tumblr is still working on your last video, and takes the next one after that.',
  8011: 'Tumblr takes no more videos from you today.',
  8023: 'Tumblr takes no more posts on this blog today.',
}

/** A call as the account: what its answer holds under `response`. */
async function api(
  ctx: PlatformCtx,
  what: string,
  path: string,
  { method = 'GET', json, form }: { method?: string; json?: object; form?: FormData } = {},
): Promise<any> {
  const go = (t: Token) =>
    ctx.fetch(`${API}/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${t.token}`,
        ...(json && { 'content-type': 'application/json' }),
      },
      body: form ?? (json && JSON.stringify(json)),
    })
  // Nothing goes out while the token is renewed, so a failure there is safe to try again.
  const no = (e: unknown) => {
    throw sentNothing(e)
  }
  let t = tokenOf(ctx)
  if (t.exp - Date.now() < 300_000) t = await renew(ctx, t).catch(no)
  let res = await go(t)
  if (res.status === 401) res = await go(await renew(ctx, t).catch(no))
  if (res.ok) return (await jsonOrThrow(res, what)).response
  const { errors } = await peekJson(res)
  const { code, detail, title } = errors?.[0] ?? {}
  const says = SAYS[code] ?? detail ?? title
  if (res.status === 401)
    throw new AuthExpiredError('Tumblr refuses this sign-in. Reconnect Tumblr.')
  if (!says || res.status >= 500 || res.status === 429) return jsonOrThrow(res, what)
  throw Object.assign(new ApiError(`${what} failed: ${says}`, res.status), {
    ...(code === 8010 && { retryable: true, retryAfterMs: 5 * 60_000 }),
  })
}
const on = (ctx: PlatformCtx, path: string) => `blog/${blogOf(ctx).id}/${path}`

/** The blogs the account posts to, its main one first. */
async function blogs(ctx: PlatformCtx): Promise<Blog[]> {
  const { user } = await api(ctx, 'Tumblr account check', 'user/info')
  return user.blogs
    .toSorted((a: any, b: any) => Number(!!b.primary) - Number(!!a.primary))
    .map((b: any) => ({
      id: b.uuid ?? b.name,
      name: b.name,
      title: b.title?.trim() || b.name,
      followers: b.followers,
    }))
}

/** Posts go to this blog from now on, or to the one they went to. */
async function use(ctx: PlatformCtx, id?: string): Promise<Account> {
  const all = await blogs(ctx)
  const blog = all.find((b) => b.id === (id ?? tokenOf(ctx).blog?.id)) ?? (id ? undefined : all[0])
  if (!blog) throw new SetupError('This Tumblr account has no such blog any more.')
  const keep = ({ followers: _, ...b }: Blog) => b
  ctx.saveToken((ctx.token = { ...tokenOf(ctx), blog: keep(blog), blogs: all.map(keep) }))
  return {
    id: blog.id,
    name: blog.title,
    handle: `@${blog.name}`,
    picture: `${API}/blog/${blog.name}.tumblr.com/avatar/128`,
  }
}

/** Tumblr counts an emoji as one, where JavaScript counts two. */
const points = (s: string) => Array.from(s).length
/** A block of text holds this many characters. */
const BLOCK = 4096
const NAME = /(?<![\w@/])@([a-z0-9][a-z0-9-]{0,31})(?![\w@.-]*[\w@-])/gi

/** The words as blocks: one for each paragraph, with what is bold, a quote, a link... in it. */
async function textBlocks(ctx: PlatformCtx, text: string) {
  const { text: words, styles } = styled(text)
  const people = new Map<string, object | null>()
  for (const [, name] of [...words.matchAll(NAME)].slice(0, 10))
    if (!people.has(name)) {
      const r = await api(ctx, 'Tumblr blog', `blog/${name}/info`).catch(() => null)
      people.set(name, r?.blog ? { uuid: r.blog.uuid, name: r.blog.name, url: r.blog.url } : null)
    }
  type Look = { at: number; length: number; is: object }
  const looks: Look[] = styles.flatMap(({ is, at, length, to }) =>
    is === 'bold' || is === 'italic'
      ? { at, length, is: { type: is } }
      : is === 'link'
        ? { at, length, is: { type: 'link', url: to } }
        : [],
  )
  const linked = (at: number) =>
    styles.some((x) => x.is === 'link' && x.at <= at && at < x.at + x.length)
  for (const m of words.matchAll(LINK_RE))
    if (!linked(m.index))
      looks.push({ at: m.index, length: m[0].length, is: { type: 'link', url: m[0] } })
  for (const m of words.matchAll(NAME)) {
    const blog = people.get(m[1])
    if (blog && !linked(m.index))
      looks.push({ at: m.index, length: m[0].length, is: { type: 'mention', blog } })
  }
  const out: object[] = []
  const add = (from: number, to: number, subtype?: string) => {
    for (const m of words.slice(from, to).matchAll(/[^\n](?:(?!\n\s*\n)[^])*/g)) {
      const all = m[0].trimEnd()
      let at = from + m.index
      const end = at + all.length
      while (at < end) {
        // Too long for one block: on to the next at a line, or between two words.
        let piece = Array.from(words.slice(at, end)).slice(0, BLOCK).join('')
        if (at + piece.length < end)
          piece = piece.replace(/(?<=[^])(?:\n[^\n]*|\s\S*)$/, '') || piece
        const upTo = at + piece.length
        const formatting = looks
          .filter((x) => x.at < upTo && x.at + x.length > at)
          .map((x) => ({
            start: points(words.slice(at, Math.max(at, x.at))),
            end: points(words.slice(at, Math.min(upTo, x.at + x.length))),
            ...x.is,
          }))
        out.push({
          type: 'text',
          subtype,
          text: piece,
          formatting: formatting.length ? formatting : undefined,
        })
        at = upTo
        while (/\s/.test(words[at] ?? '')) at++
      }
    }
  }
  let last = 0
  for (const { is, at, length } of styles.toSorted((a, b) => a.at - b.at)) {
    if ((is !== 'quote' && is !== 'pre') || at < last) continue
    add(last, at)
    add(at, at + length, is === 'quote' ? 'indented' : 'chat')
    last = at + length
  }
  add(last, words.length)
  return out
}

const YOUTUBE = /^https?:\/\/(?:(?:www|m)\.)?(?:youtube\.com\/(?:watch|shorts|live)|youtu\.be\/)/i

/** A link as a card: Tumblr reads the page itself. A video on YouTube plays there. */
function card(text: string) {
  const { text: words, styles } = styled(text)
  const url = styles.find((x) => x.is === 'link')?.to ?? words.match(LINK_RE)?.[0]
  if (!url) return []
  return [YOUTUBE.test(url) ? { type: 'video', provider: 'youtube', url } : { type: 'link', url }]
}

/** Photos two to a row, the first alone when they are odd; then a row for each of the rest. */
function rows(files: number, words: number, above?: boolean) {
  const first = above ? words : 0
  const odd = files % 2
  const photos = Array.from({ length: Math.ceil(files / 2) }, (_, n) =>
    n || !odd ? [first + n * 2 - odd, first + n * 2 - odd + 1] : [first],
  )
  const texts = Array.from({ length: words }, (_, n) => [n + (above ? 0 : files)])
  const display = (above ? [...texts, ...photos] : [...photos, ...texts]).map((blocks) => ({
    blocks,
  }))
  return files > 1 ? [{ type: 'rows', display }] : undefined
}

/** The whole post, as Tumblr takes it. */
async function postOf(
  ctx: PlatformCtx,
  text: string,
  files: object[],
  { noCard, above }: { noCard?: boolean; above?: boolean },
) {
  const { words, tags } = tumblrWords(text)
  const said = await textBlocks(ctx, words)
  const more = [...said, ...(files.length || noCard ? [] : card(words))]
  return {
    content: above ? [...more, ...files] : [...files, ...more],
    layout: rows(files.length, more.length, above),
    tags: tags.join(','),
    state: 'published',
  }
}

const fileBlock = (m: MediaFile, i: number) => {
  const media = {
    type: m.mime,
    identifier: `file${i}`,
    width: m.width ?? undefined,
    height: m.height ?? undefined,
  }
  return m.kind === 'video'
    ? { type: 'video', media }
    : { type: 'image', media: [media], alt_text: m.alt || undefined }
}

/** A photo or video of the post itself, not one it shows from elsewhere. */
const isFile = (b: any) =>
  ['image', 'video', 'audio'].includes(b.type) && !!b.media && (b.provider ?? 'tumblr') === 'tumblr'
const textIn = (content: any[]) =>
  content
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('\n\n')

/** The newest posts of the blog, 20 at a time. Not what it shared of others. */
async function newestPosts(ctx: PlatformCtx, pages: number) {
  const out: any[] = []
  for (let n = 0; n < pages; n++) {
    const q = `posts?npf=true&limit=20&offset=${n * 20}`
    const { posts } = await api(ctx, 'Tumblr posts', on(ctx, q))
    for (const p of posts)
      if (!p.parent_post_id && !p.trail?.length && (p.state ?? 'published') === 'published')
        out.push({ ...p, id: p.id_string ?? String(p.id) })
    if (posts.length < 20) break
  }
  return out
}

/** One post, or undefined once it is gone. */
const read = (ctx: PlatformCtx, id: string) =>
  api(ctx, 'Tumblr post', on(ctx, `posts/${id}`)).catch((e) => {
    if (e instanceof ApiError && e.status === 404) return undefined
    throw e
  })

/** People who say something about a post. An app cannot answer them: Tumblr has no call for it. */
const SAID = [
  'reply',
  // Under someone else's reply. Not in its docs: github.com/tumblr/docs/issues/142
  'reply_to_comment',
  'mention_in_reply',
  'mention_in_post',
  'reblog_with_content',
]

const linkOf = (ctx: PlatformCtx, id: string) => `https://www.tumblr.com/${blogOf(ctx).name}/${id}`

export const tumblr: Platform = {
  id: 'tumblr',
  name: 'Tumblr',
  short: 'tu',
  limit: 70_000,
  about: 'Post text, photos and videos to your Tumblr blog.',
  hint: 'Free, and no review needed. Register an app at Tumblr in two minutes, and paste its two keys.',
  fields: [
    { key: 'clientId', label: 'OAuth Consumer Key', secret: false, app: true },
    { key: 'clientSecret', label: 'Secret Key', secret: true, app: true },
  ],
  permissions: [
    {
      id: 'basic',
      label: 'basic',
      why: 'See your blogs, and what people say about your posts.',
      need: 'required',
    },
    { id: 'write', label: 'write', why: 'Post, change and delete.', need: 'required' },
    {
      id: 'offline_access',
      label: 'offline_access',
      why: 'Stay signed in, for posts that go out later.',
      need: 'required',
    },
  ],
  guide: ({ callbackUrl, baseUrl }) => [
    {
      title: 'Register an app',
      text: 'Press Register application. Give it a name, a few words about it and your website.',
      link: { href: 'https://www.tumblr.com/oauth/apps', label: 'Open your apps at Tumblr' },
      copy: { label: 'Application website', value: baseUrl },
    },
    {
      title: 'Say where to come back',
      text: 'Paste this under both Default callback URL and OAuth2 redirect URLs, then press Register.',
      copy: { label: 'OAuth2 redirect URL', value: callbackUrl },
    },
    {
      title: 'Copy the two keys',
      text: 'The OAuth Consumer Key is next to your app. Press Show secret key for the other one. Paste both here and save.',
    },
    {
      title: 'Connect',
      text: 'Sign in and press Allow. More than one blog? Pick the one to post to, and add another account for each of the others.',
      perms: true,
    },
  ],
  oauth: true,
  threads: false,
  firstComment: false,
  noCard: true,
  textAbove: true,
  media: {
    maxImages: 30,
    imageTypes: ['image/jpeg', 'image/png', 'image/gif', 'image/webp'],
    videoTypes: ['video/mp4', 'video/quicktime'],
    maxImageBytes: 20_000_000,
    maxVideoBytes: 500_000_000,
    maxVideoSeconds: 600,
    maxAlt: 4096,
    videoAlt: false,
  },

  async authorize(ctx, redirectUri, state) {
    const { client_id } = appOf(ctx)
    await refuseWrongApp(askToken(ctx, { grant_type: 'client_credentials' }), 'Tumblr', KEYS)
    return `https://www.tumblr.com/oauth2/authorize?${new URLSearchParams({
      client_id,
      response_type: 'code',
      scope: 'basic write offline_access',
      state,
      redirect_uri: redirectUri,
    })}`
  },

  async callback(ctx, params, redirectUri) {
    signInRefused(params, 'Tumblr')
    const t = await getToken(ctx, 'Tumblr sign-in', {
      grant_type: 'authorization_code',
      code: params.get('code') ?? '',
      redirect_uri: redirectUri,
    })
    // The blog it posted to, when this account still has it.
    const { blog } = (ctx.token as Token | undefined) ?? {}
    ctx.saveToken((ctx.token = { ...t, blog }))
    return use(ctx)
  },

  test: (ctx) => use(ctx),

  choices(ctx) {
    const { blogs: all = [] } = (ctx.token as Token | undefined) ?? {}
    return all.length > 1 ? all.map((b) => ({ id: b.id, name: `${b.title} (@${b.name})` })) : []
  },

  choose: (ctx, id) => use(ctx, id),

  renew: (ctx) => renew(ctx, tokenOf(ctx)),

  async publish(ctx, [{ text, media, noCard, textAbove }], progress) {
    const [done] = progress.done
    if (done) return { id: done, url: linkOf(ctx, done) }
    const files = pickMedia(media, this.media)
    const post = await postOf(ctx, text, files.map(fileBlock), { noCard, above: textAbove })
    const form = new FormData()
    form.append('json', JSON.stringify(post))
    for (const [i, m] of files.entries()) form.append(`file${i}`, named(m))
    progress.sending(0)
    const r = await api(ctx, 'Tumblr post', on(ctx, 'posts'), {
      method: 'POST',
      ...(files.length ? { form } : { json: post }),
    })
    const id = String(must(r.id, 'Tumblr post'))
    progress.created(0, id)
    return { id, url: linkOf(ctx, id) }
  },

  async find(ctx, { parts: [part], since, done, files }) {
    const words = async () => textIn(await textBlocks(ctx, tumblrWords(part.text).words))
    const text = await words()
    const list = (await newestPosts(ctx, 1)).filter((p) => p.timestamp * 1000 >= +since - 1000)
    return among(list, done, (p) => textIn(p.content) === text && p.content.some(isFile) === files)
  },
  findLags: true,

  async edit(ctx, { ids: [id], text, noCard, textAbove }) {
    const post = await read(ctx, id)
    if (!post) throw new ApiError('The post is gone', 404)
    const files = post.content.filter(isFile)
    const json = await postOf(ctx, text, files, { noCard, above: textAbove })
    await api(ctx, 'Tumblr edit', on(ctx, `posts/${id}`), { method: 'PUT', json })
  },

  async remove(ctx, { id }) {
    const what = 'Deleting from Tumblr'
    await api(ctx, what, on(ctx, 'post/delete'), { method: 'POST', json: { id } }).catch((e) => {
      if (!(e instanceof ApiError) || e.status !== 404) throw e
    })
  },

  async repost(ctx, id) {
    const post = await read(ctx, id)
    if (!post) throw new ApiError('The post is gone', 404)
    const r = await api(ctx, 'Tumblr reblog', on(ctx, 'posts'), {
      method: 'POST',
      json: {
        content: [],
        parent_tumblelog_uuid: post.tumblelog_uuid ?? post.blog?.uuid ?? blogOf(ctx).id,
        parent_post_id: id,
        reblog_key: post.reblog_key,
        state: 'published',
      },
    })
    return String(must(r.id, 'Tumblr reblog'))
  },
  repostIsPost: true,

  async fetchReplies(ctx, since) {
    const out: RemoteReply[] = []
    const types = SAID.map((t, i) => `types[${i}]=${t}`).join('&')
    let before = ''
    for (let page = 0; page < REPLY_PAGES; page++) {
      const q = `notifications?rollups=false&${types}${before && `&before=${before}`}`
      const { notifications: list = [] } = await api(ctx, 'Tumblr activity', on(ctx, q))
      const fresh = list.filter((n: any) => n.timestamp * 1000 >= +since)
      for (const n of fresh) {
        const who = n.from_tumblelog_name
        const text = n.reply_text ?? n.added_text ?? n.target_post_summary
        if (!SAID.includes(n.type) || !who || who === blogOf(ctx).name || !text) continue
        const post = n.target_root_post_id ?? n.target_post_id
        const about = post && String(post)
        // A reblog, or a post that names the blog, is on the blog of whoever made it.
        const there = !n.type.startsWith('reply') && n.post_id ? `${who}/${n.post_id}` : undefined
        out.push({
          remoteId: String(n.id ?? `${n.type}:${n.timestamp}:${who}`),
          threadKey: `tumblr:${who}:${about ?? n.post_id}`,
          postRemoteId: about,
          authorName: who,
          authorHandle: `@${who}`,
          text,
          createdAt: new Date(n.timestamp * 1000),
          url: there ? `https://www.tumblr.com/${there}` : about && linkOf(ctx, about),
        })
      }
      const last = String(list.at(-1)?.timestamp ?? '')
      if (!last || fresh.length < list.length || last === before) break
      before = last
    }
    return out
  },

  async watch(ctx, word, since) {
    const q = new URLSearchParams({ tag: tagOf(word), limit: '20', npf: 'true' })
    const posts: any[] = await api(ctx, 'Posts on Tumblr', `tagged?${q}`)
    const mine = new Set(tokenOf(ctx).blogs?.map((b) => b.name))
    return posts
      .filter((p) => p.timestamp * 1000 >= +since && !mine.has(p.blog_name))
      .map((p) => {
        const id = p.id_string ?? String(p.id)
        return {
          remoteId: id,
          threadKey: `tumblr:${p.blog_name}:${id}`,
          authorName: p.blog_name,
          authorHandle: `@${p.blog_name}`,
          text: textIn(p.content) || p.summary || '',
          createdAt: new Date(p.timestamp * 1000),
          url: p.post_url,
        }
      })
  },

  async metrics(ctx, ids) {
    const out: Record<string, Metrics> = {}
    await fewAtATime(
      ids,
      async (id) => {
        const q = `notes?mode=conversation&id=${id}`
        const r = await api(ctx, 'Tumblr notes', on(ctx, q)).catch((e) => {
          if (e instanceof ApiError && e.status === 404) return null
          throw e
        })
        if (!r) return
        const { total_notes: all = 0, total_likes: likes = 0, total_reblogs: reposts = 0 } = r
        // Its docs do not say whether the total counts likes and reblogs in this mode.
        const answers = (r.notes ?? []).filter((n: any) => n.type === 'reply').length
        out[id] = { likes, reposts, replies: Math.max(answers, all - likes - reposts) }
      },
      4,
    )
    return out
  },
  impressions: false,

  async followers(ctx) {
    const { id } = blogOf(ctx)
    return (await blogs(ctx)).find((b) => b.id === id)?.followers
  },

  async posts(ctx) {
    return (await newestPosts(ctx, 5)).map((p): OnAccount => {
      const files = p.content.filter(isFile)
      const tags = (p.tags ?? []).map((t: string) => `#${t.replace(/[^\p{L}\p{M}\p{N}_]/gu, '')}`)
      const text = [textIn(p.content), tags.join(' ')].filter(Boolean).join('\n\n')
      return {
        id: p.id,
        url: p.post_url,
        at: new Date(p.timestamp * 1000),
        text,
        link: p.content.find((b: any) => b.type === 'link' || (b.type === 'video' && !b.media))
          ?.url,
        files: files.some((b: any) => b.type === 'video')
          ? 'video'
          : files.length > 1
            ? 'photos'
            : files.length
              ? 'photo'
              : undefined,
      }
    })
  },

  async filesOn(ctx, id) {
    const post = await read(ctx, id)
    return (post?.content ?? []).filter(isFile).map((b: any): FileThere => ({
      url: (Array.isArray(b.media) ? b.media[0] : b.media)?.url,
      alt: b.alt_text,
    }))
  },
}
