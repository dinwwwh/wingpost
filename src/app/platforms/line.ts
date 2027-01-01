import { addDays } from '../time'
import {
  ApiError,
  AuthExpiredError,
  jsonOrThrow,
  type MediaFile,
  type Metrics,
  must,
  PartlyRead,
  peekJson,
  pickMedia,
  type Platform,
  type PlatformCtx,
  SetupError,
} from './types'

const HOUR = 3600_000

/** Signs in for a few calls: a token works for 15 minutes, and a new one costs nothing. */
async function signIn(ctx: PlatformCtx) {
  const res = await ctx.fetch('https://api.line.me/oauth2/v3/token', {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: ctx.keys.channelId.trim(),
      client_secret: ctx.keys.channelSecret.trim(),
    }),
  })
  if (res.status === 400 || res.status === 401)
    throw new AuthExpiredError(
      'LINE does not know this channel ID and secret. Copy both from LINE again.',
    )
  const token = must((await jsonOrThrow(res, 'LINE sign-in')).access_token, 'LINE sign-in')
  return (path: string, init?: { method: string; headers: Record<string, string>; body: string }) =>
    ctx.fetch(`https://api.line.me/v2/bot/${path}`, {
      ...init,
      headers: { ...init?.headers, authorization: `Bearer ${token}` },
    })
}
type Api = Awaited<ReturnType<typeof signIn>>

const read = async (api: Api, what: string, path: string) => jsonOrThrow(await api(path), what)

/** Every friend counts as one message, and LINE sends to all of them or to nobody. */
async function monthIsFull(api: Api) {
  const [{ value }, { totalUsage }] = await Promise.all(
    ['message/quota', 'message/quota/consumption'].map((x) => read(api, 'LINE messages', x)),
  ).catch(() => [{}, {}] as any[])
  const left = value && totalUsage != null && Math.max(value - totalUsage, 0)
  return new SetupError(
    `LINE has too few messages left this month to reach all your friends${
      left == null ? '' : ` (${left} of ${value})`
    }: each friend counts as one. Pick a larger plan in LINE Official Account Manager, or wait until next month.`,
  )
}

/** Friends load it from here, now and when they scroll back: LINE does not say that it keeps a copy. */
async function shown(m: MediaFile) {
  const [url, small] = await Promise.all([
    m.publicUrl(m.kind === 'image' ? 2048 : undefined, true),
    m.publicUrl(640, true),
  ])
  return { type: m.kind, originalContentUrl: url, previewImageUrl: small }
}

export const line: Platform = {
  id: 'line',
  name: 'LINE',
  short: 'L',
  limit: 5000,
  about: 'Send a post to all friends of your LINE Official Account.',
  hint: 'Turn on the Messaging API of your LINE Official Account, then paste its channel ID and secret here. Free, and no review needed.',
  fields: [
    { key: 'channelId', label: 'Channel ID', placeholder: '2001234567', secret: false },
    { key: 'channelSecret', label: 'Channel secret', placeholder: '9f8e7d…', secret: true },
  ],
  permissions: [],
  guest: {
    they: 'In LINE Official Account Manager, open Settings, then Messaging API, and turn it on. It shows a channel ID and a channel secret. With them, posts go to your friends on LINE. You can make a new secret any time in the LINE Developers Console.',
    link: { href: 'https://manager.line.biz/', label: 'Open LINE' },
  },
  guide: () => [
    {
      title: 'Turn on the Messaging API',
      text: 'Open LINE Official Account Manager and pick your account (making one is free). Open Settings, then Messaging API, and press Enable Messaging API. LINE asks for a provider: type your own name or your shop’s.',
      link: { href: 'https://manager.line.biz/', label: 'Open LINE' },
    },
    {
      title: 'Copy the channel ID and secret',
      text: 'The same page now shows both. Paste them here.',
    },
    {
      title: 'Know what a post counts',
      text: 'A post goes to everyone who has your account as a friend, and each of them counts as one message. How many you can send in a month is in your LINE plan: the free one has 200 in Japan. A post for more friends than you have messages left is sent to nobody.',
    },
  ],
  oauth: false,
  threads: false,
  firstComment: false,
  // Five messages at most, one of them the text.
  media: {
    maxImages: 4,
    mixed: true,
    imageTypes: ['image/jpeg', 'image/png'],
    jpeg: true,
    videoTypes: ['video/mp4'],
    maxVideoBytes: 200_000_000,
    noHevc: true,
    needsCover: true,
    byUrl: 'lasting',
  },
  silent: true,
  textAbove: true,
  noRemove: 'LINE cannot take back a message that went to all your friends.',

  async test(ctx) {
    const me = await read(await signIn(ctx), 'LINE account check', 'info')
    return {
      id: me.userId,
      name: me.displayName,
      handle: me.premiumId ?? me.basicId,
      picture: me.pictureUrl,
    }
  },

  async publish(ctx, [part], progress) {
    // Out already, though its answer was lost.
    if (progress.done[0]) return { id: progress.done[0] }
    const files = await Promise.all(pickMedia(part.media, this.media).map(shown))
    const words = part.text.trim() ? [{ type: 'text', text: part.text }] : []
    const api = await signIn(ctx)
    progress.sending(0)
    const res = await api('message/broadcast', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        // With the same key, LINE sends it only once, however often it is asked.
        'x-line-retry-key': Bun.randomUUIDv5(progress.key(0), 'url'),
      },
      body: JSON.stringify({
        messages: part.textAbove ? [...words, ...files] : [...files, ...words],
        notificationDisabled: !!part.silent,
      }),
    })
    const before = res.status === 409 && res.headers.get('x-line-accepted-request-id')
    if (!before && !res.ok) {
      const { message, details } = await peekJson(res)
      if (res.status === 429 && /monthly limit/i.test(message)) throw await monthIsFull(api)
      if (res.status === 400 && details?.[0])
        throw new ApiError(`LINE post failed (400): ${details[0].message}`, 400)
      await jsonOrThrow(res, 'LINE post')
    }
    const id = must(before || res.headers.get('x-line-request-id'), 'LINE post')
    progress.created(0, id)
    return { id }
  },

  // It knows a key for 24 hours.
  keyed: true,
  find: async (_, { again, since }) =>
    again && Date.now() - +since < 20 * HOUR ? null : undefined,

  async followers(ctx) {
    const api = await signIn(ctx)
    // Counted once a day, in Japan's time. A new day takes a while.
    for (const ago of [1, 2, 3]) {
      const day = addDays(new Date(Date.now() + 9 * HOUR).toISOString().slice(0, 10), -ago)
      const x = await read(api, 'LINE friends', `insight/followers?date=${day.replaceAll('-', '')}`)
      if (x.status === 'ready') return Math.max(x.followers - (x.blocks ?? 0), 0)
    }
    return undefined
  },

  async metrics(ctx, ids) {
    const api = await signIn(ctx)
    const out: Record<string, Metrics> = {}
    for (const id of ids)
      try {
        const { overview } = await read(
          api,
          'LINE numbers',
          `insight/message/event?requestId=${id}`,
        )
        // Under 20 people LINE does not say, to keep who it was to them.
        if (overview?.uniqueImpression != null)
          out[id] = {
            impressions: overview.uniqueImpression,
            clicks: overview.uniqueClick ?? undefined,
            likes: 0,
            reposts: 0,
            replies: 0,
          }
      } catch (e) {
        // 60 an hour.
        if (e instanceof ApiError && e.status === 429) throw new PartlyRead(out, e)
        throw e
      }
    return out
  },
}
