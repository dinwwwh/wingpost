import { httpUrl } from '../../core/errors'
import { withoutMarkdown } from '../markdown'
import { article, escape } from './article'
import { articleWords } from './count'
import {
  ApiError,
  AuthExpiredError,
  fileName,
  jsonOrThrow,
  type Metrics,
  must,
  type Platform,
  type PlatformCtx,
  type PublishPart,
  sentNothing,
  SetupError,
} from './types'

/** `root`: where its readers find it. `archive`: past emails are pages there that anyone can open. */
type Token = { list: number; root: string; archive: boolean }

/** Where it runs, as typed or as copied from its dashboard: often a server at home, without https. */
function server(ctx: PlatformCtx): URL {
  const typed = ctx.keys.server?.trim() ?? ''
  const at = httpUrl(/^https?:\/\//i.test(typed) ? typed : `https://${typed}`)
  if (!at) throw new SetupError('The address should look like https://lists.example.com')
  return new URL(`${at.pathname.replace(/\/+(admin(\/.*)?)?$/, '')}/`, at)
}

type Init = { method?: string; json?: unknown; body?: FormData }
async function api(ctx: PlatformCtx, what: string, path: string, init: Init = {}) {
  const res = await ctx.fetch(new URL(`api/${path}`, server(ctx)), {
    method: init.method ?? (init.json || init.body ? 'POST' : 'GET'),
    headers: {
      authorization: `token ${ctx.keys.username?.trim()}:${ctx.keys.token?.trim()}`,
      ...(init.json ? { 'content-type': 'application/json' } : {}),
    },
    body: init.json ? JSON.stringify(init.json) : init.body,
  })
  if (res.status === 401 || res.status === 403)
    throw new AuthExpiredError(
      `${server(ctx).host} does not let this API user in. In listmonk, open Admin › Users: it needs a role that may read lists, manage and send campaigns, and manage media.`,
    )
  return (await jsonOrThrow(res, what)).data
}

/** Known from the last test, or from one now. */
async function signedIn(ctx: PlatformCtx): Promise<Token> {
  if (!ctx.token) await listmonk.test(ctx)
  return ctx.token
}

const KEY = 'X-Wingpost-Post'

/** Words of its own templates ({{ … }}) go out as they are. */
const still = (words: string) => words.replaceAll('{{', '{{ "{{" }}')
/**
 * An address as its own link, so that it counts who follows it: only made of the signs it knows, as
 * on any other the mark would stay in the address. Before 6.1, "%" is not one of them.
 */
const tracked = (to: string) =>
  /^https?:\/\/[\p{L}\p{N}_\-.~!#$&'()*+,/:;=?@]+$/u.test(to) ? `${to}@TrackLink` : to

/** The words as HTML for an email. */
const content = (text: string) =>
  article(text, {
    paragraph: (words) => `<p>${words}</p>`,
    heading: (words, level) => `<h${level}>${words}</h${level}>`,
    quote: (words) => `<blockquote>${words}</blockquote>`,
    code: (words) => `<pre style="white-space:pre-wrap"><code>${words}</code></pre>`,
    list: (items, ordered, start) =>
      ordered ? `<ol${start === 1 ? '' : ` start="${start}"`}>${items}</ol>` : `<ul>${items}</ul>`,
    item: (words) => `<li>${words}</li>`,
    table: (rows) => `<table>${rows}</table>`,
    rule: '<hr>',
    image: (img) => `<p>${img}</p>`,
    button: (words, to) => `<p><a class="button" href="${to}">${words}</a></p>`,
    embed: (url) => `<p><a href="${escape(url)}">${escape(url)}</a></p>`,
  }).replace(/(<a [^>]*?href=")([^"]*)/g, (_, start, to) => start + tracked(to))

const wordsOf = ({ text, media }: Pick<PublishPart, 'text' | 'media'>) =>
  articleWords(text || media[0].alt || media[0].name.replace(/\.\w+$/, ''))

/** What its readers can open, where it keeps past emails. */
const pageOf = ({ root, archive }: Token, x: any): string | undefined =>
  archive && x.archive ? `${root}/archive/${x.archive_slug || x.uuid}` : undefined

const campaign = (ctx: PlatformCtx, id: string) =>
  api(ctx, 'listmonk campaign check', `campaigns/${id}?no_body=true`)

/** The emails since then that went out to this list, newest first (of its newest 1,000). */
async function newest(ctx: PlatformCtx, since = new Date(0)): Promise<any[]> {
  const { list } = await signedIn(ctx)
  const all: any[] = []
  for (let page = 1; page <= 10; page++) {
    const path = `campaigns?order_by=created_at&order=DESC&per_page=100&page=${page}&no_body=true`
    const { results } = await api(ctx, 'listmonk campaigns', path)
    all.push(...results)
    if (results.length < 100 || new Date(results.at(-1).created_at) < since) break
  }
  // One that was just told to start has no time of it yet.
  return all
    .filter((x) => !['draft', 'scheduled'].includes(x.status))
    .map((x) => ({ ...x, id: String(x.id), at: new Date(x.started_at ?? x.updated_at) }))
    .filter((x) => x.at >= since && x.lists?.some((l: any) => l.id === list))
}

export const listmonk: Platform = {
  id: 'listmonk',
  name: 'listmonk',
  short: 'lm',
  limit: 70_000,
  about: 'Email a post to your subscribers, from your own listmonk server.',
  hint: 'Make an API user in listmonk and paste its token here.',
  fields: [
    {
      key: 'server',
      label: 'Address of listmonk',
      placeholder: 'https://lists.example.com',
      secret: false,
    },
    { key: 'username', label: 'API user', placeholder: 'wingpost', secret: false },
    { key: 'token', label: 'Token', placeholder: 'eD5x…', secret: true },
    {
      key: 'list',
      label: 'List (if you have several)',
      placeholder: 'Newsletter',
      secret: false,
      loose: true,
      optional: true,
    },
  ],
  guide: () => [
    {
      title: 'Make an API user',
      text: 'In listmonk, open Admin › Users and add one of the type API, named wingpost. Its role needs to read lists, manage and send campaigns, and manage media. Save it, and copy the token: it is shown only once.',
      perms: true,
    },
    {
      title: 'Pick the list',
      text: 'A channel emails one list. With several lists, type the name of the one it is for. Add another account for another list.',
    },
  ],
  permissions: [
    {
      id: 'api-user',
      label: 'An API user',
      why: 'Emails your posts, and reads how often they are opened. You can delete it any time.',
      need: 'required',
    },
  ],
  oauth: false,
  threads: false,
  firstComment: false,
  noRemove: 'An email cannot be taken back.',
  media: {
    maxImages: 20,
    noVideo: 'cannot send a video by email. Put a link to it in the text.',
    // Not every mail app shows WebP.
    imageTypes: ['image/jpeg', 'image/png', 'image/gif'],
    maxSide: 2000,
  },

  async test(ctx) {
    const { host } = server(ctx)
    const all: any[] = (await api(ctx, 'listmonk lists', 'lists?per_page=all')).results
    const typed = ctx.keys.list?.trim().toLowerCase()
    const names = all.map((x) => `“${x.name}”`).join(', ')
    if (!all.length) throw new SetupError(`${host} has no list yet. Make one there first.`)
    if (!typed && all.length > 1)
      throw new SetupError(`Type the name of the list to email. There are ${names}.`)
    const list = typed ? all.find((x) => x.name.trim().toLowerCase() === typed) : all[0]
    if (!list) throw new SetupError(`There is no list of that name. There are ${names}.`)
    const { root_url } = await api(ctx, 'listmonk settings', 'config')
    const root = root_url.replace(/\/+$/, '')
    // As it comes: every link and photo in an email would lead to the reader's own device.
    if (/^https?:\/\/(localhost|127\.)/.test(root) && !/^(localhost|127\.)/.test(host))
      throw new SetupError(
        `listmonk does not know its own address yet. Type it there in Settings › General › Root URL.`,
      )
    // Only a list that anyone can join has its past emails open to anyone.
    const archive =
      list.type === 'public' &&
      (await ctx.fetch(new URL('api/public/archive?per_page=1', server(ctx)))).ok
    ctx.saveToken({ list: list.id, root, archive } satisfies Token)
    return { id: `${host}/${list.id}`, name: list.name, handle: host }
  },

  async publish(ctx, [part], progress) {
    const about = await signedIn(ctx)
    // Out already, though its answer was lost.
    if (progress.done[0]) {
      const x = await campaign(ctx, progress.done[0])
      return { id: progress.done[0], url: pageOf(about, x) }
    }
    const { title, body, tags } = wordsOf(part)
    const photos: string[] = []
    for (const m of part.media) {
      const what = `listmonk upload of ${m.name}`
      const form = new FormData()
      form.append('file', new File([m.file], fileName(m), { type: m.mime }))
      const { url } = await api(ctx, what, 'media', { body: form }).catch((e) => {
        throw sentNothing(e)
      })
      photos.push(`<p><img src="${escape(must(url, what))}" alt="${escape(m.alt)}"></p>`)
    }
    const [top, ...rest] = photos
    const made = await api(ctx, 'listmonk campaign', 'campaigns', {
      json: {
        name: title,
        subject: still(title),
        lists: [about.list],
        content_type: 'html',
        body: still([top, content(body), ...rest].filter(Boolean).join('\n')),
        altbody: still(withoutMarkdown(body)),
        tags,
        archive: about.archive,
        // To find it by, should the answer get lost. The name is no help: another may have the same.
        headers: [{ [KEY]: progress.key(0) }],
      },
    }).catch((e) => {
      throw sentNothing(e)
    })
    const id = String(must(made.id, 'listmonk campaign'))
    progress.sending(0)
    await api(ctx, 'listmonk campaign', `campaigns/${id}/status`, {
      method: 'PUT',
      json: { status: 'running' },
    }).catch(async (e) => {
      // Refused: the next try makes a new one.
      if (e instanceof ApiError && e.status < 500)
        await api(ctx, 'listmonk draft', `campaigns/${id}`, { method: 'DELETE' }).catch((x) =>
          ctx.log('listmonk draft', x.message),
        )
      throw e
    })
    progress.created(0, id)
    return { id, url: pageOf(about, made) }
  },

  async takenBack(ctx, id) {
    const { status, sent, to_send } = await campaign(ctx, id)
    const some = `The email went to ${sent} of ${to_send} people, then`
    if (status === 'paused')
      return `${some} listmonk stopped. Its log says why. You can start it again there.`
    if (status === 'cancelled') return `${some} it was cancelled in listmonk.`
    if (status !== 'finished') return undefined
    return to_send ? null : 'The email went to nobody: the list has no confirmed subscribers.'
  },

  async find(ctx, { key, since }) {
    const all = await newest(ctx, since)
    return all.find((x) => x.headers?.some((h: any) => h[KEY] === key))?.id ?? null
  },

  async posts(ctx, since) {
    const about = await signedIn(ctx)
    return (await newest(ctx, since)).map((x) => ({
      id: x.id,
      url: pageOf(about, x),
      at: x.at,
      text: x.name,
    }))
  },

  async followers(ctx) {
    const { list } = await signedIn(ctx)
    const x = await api(ctx, 'listmonk list', `lists/${list}`)
    const { confirmed = 0, unconfirmed = 0 } = x.subscriber_statuses ?? {}
    // Those who did not say yes get no email of a list that asks for it.
    return x.optin === 'double' ? confirmed : confirmed + unconfirmed
  },

  async metrics(ctx, ids) {
    const out: Record<string, Metrics> = {}
    for (const id of ids) {
      const x = await campaign(ctx, id).catch((e) => {
        // Its answer for one that was deleted there.
        if (e instanceof ApiError && e.status === 400) return undefined
        throw e
      })
      if (x) out[id] = { likes: 0, reposts: 0, replies: 0, impressions: x.views, clicks: x.clicks }
    }
    return out
  },
}
