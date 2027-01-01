import { placed } from '../photo-places'
import { asImage, asMarkdown, photosIn } from './article'
import { blogWords, siteOf } from './count'
import {
  type Account,
  among,
  ApiError,
  AuthExpiredError,
  jsonOrThrow,
  type MediaFile,
  must,
  named,
  type Platform,
  type PlatformCtx,
  SetupError,
  uploadEach,
} from './types'

// Micropub is one way to post to many blogs (w3.org/TR/micropub): a website says at which address
// it takes posts, and an app sends them there with a token. Micro.blog, Pika and Indiekit know it.

/** `to`: the blog to post to, where one address takes posts for several (Micro.blog). */
type Token = { endpoint: string; media?: string; to?: string }

const IMAGES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp']

function site(ctx: PlatformCtx): URL {
  const at = siteOf(ctx.keys.site ?? '')
  if (!at) throw new SetupError('The website should look like example.com')
  return at
}
const nameOf = ({ host, pathname }: URL) => `${host}${pathname.replace(/\/$/, '')}`

/** Asks the website where it takes posts: a header or a line of its page says so. */
async function findEndpoint(ctx: PlatformCtx) {
  const home = site(ctx)
  const res = await ctx.fetch(home, { headers: { accept: 'text/html' } })
  const page = await res.text()
  let found =
    /<([^>]+)>\s*;[^,]*\brel="?(?:[^",;]* )?micropub\b(?!-)/.exec(
      res.headers.get('link') ?? '',
    )?.[1] ?? null
  new HTMLRewriter()
    .on('link[rel~="micropub"][href]', {
      element: (el) => void (found ??= el.getAttribute('href')),
    })
    .transform(page)
  // Its blogs do not say it.
  if (home.host.endsWith('.pika.page')) found ??= 'https://pika.page/micropub'
  const url = found && URL.parse(found, res.url || home.href)
  if (!url || url.protocol !== 'https:')
    throw new SetupError(
      `${home.host} does not say where it takes posts from apps (Micropub). Check the address, or look for Micropub in the settings of your blog.`,
    )
  return url.href
}

type Init = { query?: Record<string, string>; json?: unknown; body?: FormData }
async function call(ctx: PlatformCtx, what: string, to: string, init: Init = {}) {
  const url = new URL(to)
  for (const [k, v] of Object.entries(init.query ?? {})) url.searchParams.set(k, v)
  const res = await ctx.fetch(url, {
    method: init.json || init.body ? 'POST' : 'GET',
    headers: {
      authorization: `Bearer ${ctx.keys.token?.trim()}`,
      accept: 'application/json',
      ...(init.json ? { 'content-type': 'application/json' } : {}),
    },
    body: init.json ? JSON.stringify(init.json) : init.body,
  })
  if (res.status === 401)
    throw new AuthExpiredError(
      `${site(ctx).host} does not take this token. Make a new one in the settings of your blog.`,
    )
  return res
}
/** Reads something. */
const ask = async (ctx: PlatformCtx, what: string, query: Record<string, string>) =>
  jsonOrThrow(await call(ctx, what, (await signedIn(ctx)).endpoint, { query }), what)

/** Sends something. Where it is then: a few say so only in words, or not at all. */
async function send(ctx: PlatformCtx, what: string, to: string, init: Init) {
  const res = await call(ctx, what, to, init)
  if (!res.ok) await jsonOrThrow(res, what)
  void res.body?.cancel()
  const at = res.headers.get('location')
  return at ? new URL(at, to).href : undefined
}

/** Known from the last test, or from one now. */
async function signedIn(ctx: PlatformCtx): Promise<Token> {
  if (!ctx.token) await micropub.test(ctx)
  return ctx.token
}

async function upload(ctx: PlatformCtx, m: MediaFile) {
  const what = `Upload of ${m.name}`
  const { media } = await signedIn(ctx)
  if (!media) throw new ApiError(`${site(ctx).host} takes no photos from apps.`, 400)
  const body = new FormData()
  body.append('file', named(m))
  return { url: must(await send(ctx, what, media, { body }), what), alt: m.alt, n: m.n }
}

/** What a post says, as the one who wrote it typed it, where the blog knows that. */
const said = (properties: any): string => {
  const [x] = properties.content ?? []
  return String(x?.value ?? x?.markdown ?? x?.html ?? x ?? '').trim()
}

/** The newest posts from `since`. Not every blog can tell. */
async function newest(ctx: PlatformCtx, since: Date, limit: number): Promise<any[]> {
  const { items = [] } = await ask(ctx, 'Blog posts', { q: 'source', limit: String(limit) })
  return items
    .map((x: any) => ({ ...x.properties, id: x.properties?.url?.[0] }))
    .filter((x: any) => x.id && !x.deleted && x['post-status']?.[0] !== 'draft')
    .filter((x: any) => !(new Date(x.published?.[0]) < since))
}

/** The pictures before and after the words: those of the post, as they were sent. */
const PICTURES = /^(?:!\[[^\]\n]*\]\(\S+\)\s*)+|(?:\s*!\[[^\]\n]*\]\(\S+\))+$/g

export const micropub: Platform = {
  id: 'micropub',
  name: 'Micropub',
  short: 'mp',
  limit: 70_000,
  about: 'Post on your blog at Micro.blog or Pika, or on any website that takes Micropub.',
  hint: 'Type the address of your blog, and paste a token made in its settings.',
  fields: [
    { key: 'site', label: 'Website', placeholder: 'ana.micro.blog', secret: false },
    { key: 'token', label: 'Token', secret: true },
  ],
  guest: {
    they: 'Make a token in the settings of your blog: on Micro.blog under Account, then Edit Apps; on Pika under Settings, then App tokens. You can delete it there any time.',
  },
  guide: () => [
    {
      title: 'Make a token',
      text: 'On Micro.blog, open Account, then Edit Apps, and make a token named Wingpost. On Pika, open Settings, then App tokens, and allow it to read, write, publish and delete. Other websites have it where they speak of Micropub or IndieAuth.',
      link: { href: 'https://micro.blog/account/apps', label: 'Open Micro.blog' },
      perms: true,
    },
    {
      title: 'Paste it here',
      text: 'With the address of your blog, as people open it.',
    },
  ],
  permissions: [
    {
      id: 'token',
      label: 'Token',
      why: 'Publishes, changes and deletes posts. You can delete it in the settings of your blog any time.',
      need: 'required',
    },
  ],
  oauth: false,
  threads: false,
  firstComment: false,
  summary: true,
  impressions: false,
  media: {
    maxImages: 20,
    imageTypes: IMAGES,
    noVideo: 'takes no videos. Put a YouTube link on a line of its own instead.',
  },

  async test(ctx): Promise<Account> {
    const what = 'Micropub check'
    if (!ctx.keys.token?.trim()) throw new SetupError('Paste the token of your blog.')
    const home = site(ctx)
    const endpoint = await findEndpoint(ctx)
    const about = await jsonOrThrow(
      await call(ctx, what, endpoint, { query: { q: 'config' } }),
      what,
    )
    const blog = (about.destination ?? []).find(
      (x: any) => URL.parse(x.uid)?.host === home.host,
    ) as { uid: string; name?: string } | undefined
    const media = about['media-endpoint']
    ctx.saveToken(
      (ctx.token = {
        endpoint,
        media: media && new URL(media, endpoint).href,
        to: blog?.uid,
      } satisfies Token),
    )
    return { id: nameOf(home), name: blog?.name || nameOf(home), handle: nameOf(home) }
  },

  async publish(ctx, [part], progress) {
    // Out already, though its answer was lost.
    if (progress.done[0]) return { id: progress.done[0], url: progress.done[0] }
    const { endpoint, to } = await signedIn(ctx)
    const { title, body, tags } = blogWords(part.text)
    const { between, others } = placed(body, part.media)
    const photos = new Map((await uploadEach(between, (m) => upload(ctx, m))).map((m) => [m.n!, m]))
    const files = await uploadEach(others, (m) => upload(ctx, m))
    const [top, ...rest] = files.map((m) => asImage(m))
    const more = to ? { 'mp-destination': to } : {}
    progress.sending(0)
    const what = 'Blog post'
    const at = await send(ctx, what, endpoint, {
      json: {
        type: ['h-entry'],
        properties: {
          ...(title && { name: [title] }),
          content: [[top, asMarkdown(body, photos), ...rest].filter(Boolean).join('\n\n')],
          ...(tags.length && { category: tags }),
          ...(part.summary && { summary: [part.summary] }),
        },
        ...more,
      },
    })
    const id = must(at, what)
    progress.created(0, id)
    return { id, url: id }
  },

  async remove(ctx, { id: url }) {
    const { endpoint } = await signedIn(ctx)
    await send(ctx, 'Deleting from your blog', endpoint, { json: { action: 'delete', url } }).catch(
      (e) => {
        if (!(e instanceof ApiError) || ![404, 410].includes(e.status)) throw e
      },
    )
  },

  async edit(ctx, { ids: [url], text }) {
    const { endpoint } = await signedIn(ctx)
    const now = await ask(ctx, 'Blog post check', { q: 'source', url })
    const old = said(now.properties ?? {}).match(PICTURES) ?? []
    // One that the words themselves name is theirs, not of the post.
    const own = old
      .flatMap((x) => x.match(/!\[[^\]\n]*\]\(\S+\)/g)!)
      .filter((x) => !text.includes(/\((\S+)\)$/.exec(x)![1]) && !photosIn(x).size)
    const first = own.length > 0 && said(now.properties).startsWith(own[0])
    const { title, body, tags } = blogWords(text)
    const words = asMarkdown(body, photosIn(said(now.properties ?? {})))
    const movedTo = await send(ctx, 'Changing the post on your blog', endpoint, {
      json: {
        action: 'update',
        url,
        replace: {
          ...((title || now.properties?.name) && { name: [title] }),
          content: [
            [first && own[0], words, ...own.slice(first ? 1 : 0)].filter(Boolean).join('\n\n'),
          ],
          ...(tags.length && { category: tags }),
        },
      },
    })
    // A new title can give it a new address.
    return { movedTo: movedTo === url ? undefined : movedTo }
  },

  async find(ctx, { text, since, done }) {
    const { title, body } = blogWords(text)
    // Photos may stand between them.
    const wordsIn = (text: string) =>
      text
        .split(/\n{2,}/)
        .filter((x) => x.replace(PICTURES, ''))
        .join('\n\n')
    const words = wordsIn(asMarkdown(body))
    // Some blogs (Pika) tell of a post by its address only.
    const all = await newest(ctx, since, 20).catch((e) => {
      if (!(e instanceof ApiError) || e.status >= 500) throw e
    })
    if (!all) return undefined
    return among(all, done, (x) =>
      title ? x.name?.[0] === title : !!words && wordsIn(said(x)).includes(words),
    )
  },

  posts: async (ctx, since) =>
    (await newest(ctx, since ?? new Date(0), 100)).map((x) => ({
      id: x.id,
      url: x.id,
      at: new Date(x.published?.[0]),
      text: [x.name?.[0], said(x).replace(PICTURES, '')].filter(Boolean).join('\n\n'),
      files: said(x).match(PICTURES) ? 'photo' : undefined,
    })),
}
