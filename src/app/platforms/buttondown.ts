import { placed } from '../photo-places'
import { articleOf } from './article'
import { around, emailHtml } from './email'
import {
  ApiError,
  AuthExpiredError,
  fileName,
  jsonOrThrow,
  type MediaFile,
  type Metrics,
  must,
  type Platform,
  type PlatformCtx,
  sentNothing,
  SetupError,
} from './types'

/** `archive`: past emails are pages there that anyone can open. */
type Token = { archive: boolean }

type Init = { method?: string; json?: object; body?: FormData }
async function api(ctx: PlatformCtx, what: string, path: string, init: Init = {}) {
  const res = await ctx.fetch(`https://api.buttondown.com/v1/${path}`, {
    method: init.method ?? (init.json || init.body ? 'POST' : 'GET'),
    headers: {
      authorization: `Token ${ctx.keys.apiKey?.trim()}`,
      ...(init.json && { 'content-type': 'application/json' }),
    },
    body: init.json ? JSON.stringify(init.json) : init.body,
  })
  if (res.status === 401)
    throw new AuthExpiredError('Buttondown does not know this API key. Copy it there again.')
  return jsonOrThrow(res, what)
}

/** Known from the last test, or from one now. */
async function signedIn(ctx: PlatformCtx): Promise<Token> {
  if (!ctx.token) await buttondown.test(ctx)
  return ctx.token
}

/** Words of its own templates ({{ … }} and {% … %}) go out as they are. */
const still = (words: string) => words.replace(/\{[{%#]/g, (m) => `{{ '${m}' }}`)

const BUTTON =
  'style="display:inline-block;padding:10px 18px;background:#1c1917;color:#fff;text-decoration:none"'

/** What anyone can open, where it keeps past emails. */
const pageOf = ({ archive }: Token, x: any): string | undefined =>
  archive && x.archival_mode === 'enabled' ? x.absolute_url : undefined

/** The emails since then that are out or on their way, newest first (of its newest 1,000). */
async function newest(ctx: PlatformCtx, since = new Date(0)): Promise<any[]> {
  const out: any[] = []
  for (let page = 1; page <= 10; page++) {
    const path = `emails?ordering=-creation_date&excluded_fields=body&page=${page}`
    const { results, next } = await api(ctx, 'Buttondown emails', path)
    out.push(...results)
    if (!next || new Date(results.at(-1).creation_date) < since) break
  }
  return out
    .filter((x) => !['draft', 'scheduled', 'deleted', 'transactional'].includes(x.status))
    .map((x) => ({ ...x, at: new Date(x.publish_date ?? x.creation_date) }))
    .filter((x) => x.at >= since)
}

export const buttondown: Platform = {
  id: 'buttondown',
  name: 'Buttondown',
  short: 'bd',
  limit: 70_000,
  about: 'Email a post to the subscribers of your Buttondown newsletter.',
  hint: 'Copy the API key of your newsletter and paste it here.',
  fields: [{ key: 'apiKey', label: 'API key', placeholder: '1b0b1a2c-…', secret: true }],
  guide: () => [
    {
      title: 'Copy the API key',
      text: 'In Buttondown, open API › Keys and copy the primary key. Or make one named Wingpost: it needs write access to emails and sending, and read access to subscribers and newsletter settings.',
      link: { href: 'https://buttondown.com/keys', label: 'Open Buttondown' },
      perms: true,
    },
    {
      title: 'Another newsletter',
      text: 'Each newsletter has a key of its own: add another account for it.',
    },
  ],
  permissions: [
    {
      id: 'key',
      label: 'API key',
      why: 'Emails your posts, and reads how often they are opened. You can replace it any time.',
      need: 'required',
    },
  ],
  oauth: false,
  threads: false,
  firstComment: false,
  original: true,
  summary: true,
  noRemove: 'An email cannot be taken back.',
  media: {
    maxImages: 20,
    noVideo: 'cannot send a video by email. Put a link to it in the text.',
    // Not every mail app shows WebP.
    imageTypes: ['image/jpeg', 'image/png', 'image/gif'],
    maxSide: 2000,
  },

  async test(ctx) {
    const { results } = await api(ctx, 'Buttondown newsletters', 'newsletters')
    // A main key sees all newsletters of the person, and works for the one it is of.
    const key = ctx.keys.apiKey?.trim().toLowerCase()
    const its = results.find((x: any) => x.api_key?.toLowerCase() === key) ?? results[0]
    if (!its) throw new SetupError('There is no newsletter for this API key.')
    ctx.saveToken({ archive: (its.archive_visibility ?? 'enabled') === 'enabled' } satisfies Token)
    return { id: its.id, name: its.name, handle: its.username, picture: its.icon || undefined }
  },

  async publish(ctx, [part], progress) {
    const about = await signedIn(ctx)
    // Out already, though its answer was lost.
    if (progress.done[0]) {
      const x = await api(ctx, 'Buttondown email check', `emails/${progress.done[0]}`)
      return { id: progress.done[0], url: pageOf(about, x) }
    }
    const { title, body } = articleOf(part)
    const { between, others } = placed(body, part.media)
    const photos = new Map<MediaFile, { url: string; alt: string }>()
    for (const m of part.media) {
      const what = `Buttondown upload of ${m.name}`
      const form = new FormData()
      form.append('image', new File([m.file], fileName(m), { type: m.mime }))
      const { image } = await api(ctx, what, 'images', { body: form }).catch((e) => {
        throw sentNothing(e)
      })
      photos.set(m, { url: must(image, what), alt: m.alt })
    }
    const words = emailHtml(body, BUTTON, new Map(between.map((m) => [m.n!, photos.get(m)!])))
    const html = around(
      others.map((m) => photos.get(m)!),
      words,
    )
    const cover = photos.get(others[0] ?? between[0])
    const made = await api(ctx, 'Buttondown email', 'emails', {
      json: {
        status: 'draft',
        subject: still(title),
        // Said out loud: it would guess from the words else.
        body: `<!-- buttondown-editor-mode: fancy -->${still(html)}`,
        ...(cover && { image: cover.url }),
        ...(part.original && { canonical_url: part.original }),
        ...(part.summary && { description: part.summary }),
        // To find it by, should the answer get lost.
        metadata: { wingpost: progress.key(0) },
      },
    }).catch((e) => {
      throw sentNothing(e)
    })
    const id = String(must(made.id, 'Buttondown email'))
    progress.sending(0)
    await api(ctx, 'Buttondown email', `emails/${id}`, {
      method: 'PATCH',
      json: { status: 'about_to_send' },
    }).catch(async (e) => {
      // Refused: the next try makes a new one.
      if (e instanceof ApiError && e.status < 500)
        await api(ctx, 'Buttondown draft', `emails/${id}`, { method: 'DELETE' }).catch((x) =>
          ctx.log('Buttondown draft', x.message),
        )
      throw e
    })
    progress.created(0, id)
    return { id, url: pageOf(about, made) }
  },

  async takenBack(ctx, id) {
    const { status, analytics } = await api(ctx, 'Buttondown email check', `emails/${id}`)
    if (status === 'sent')
      return analytics?.recipients === 0
        ? 'The email went to nobody: the newsletter has no confirmed subscribers.'
        : null
    if (['paused', 'throttled', 'errored', 'partially_sent', 'draft', 'deleted'].includes(status))
      return `Buttondown did not send the email to everyone. It says there: ${status.replaceAll('_', ' ')}.`
    return undefined
  },

  async find(ctx, { key, since }) {
    return (await newest(ctx, since)).find((x) => x.metadata?.wingpost === key)?.id ?? null
  },

  async posts(ctx, since) {
    const about = await signedIn(ctx)
    return (await newest(ctx, since)).map((x) => ({
      id: x.id,
      url: pageOf(about, x),
      at: x.at,
      text: x.subject,
      files: x.image ? 'photo' : undefined,
    }))
  },

  async followers(ctx) {
    // Those who get its emails.
    const types = ['regular', 'premium', 'gifted', 'trialed', 'churning', 'past_due']
    const path = `subscribers?${types.map((x) => `type=${x}`).join('&')}`
    return (await api(ctx, 'Buttondown subscribers', path)).count
  },

  async metrics(ctx, ids) {
    const out: Record<string, Metrics> = {}
    for (const id of ids) {
      const x = await api(ctx, 'Buttondown numbers', `emails/${id}/analytics`).catch((e) => {
        // Deleted there.
        if (e instanceof ApiError && e.status === 404) return undefined
        throw e
      })
      if (x)
        out[id] = {
          likes: 0,
          reposts: 0,
          replies: x.replies + x.comments,
          impressions: x.opens,
          clicks: x.clicks,
        }
    }
    return out
  },
}
