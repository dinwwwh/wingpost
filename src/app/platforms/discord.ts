import { ApiError, AuthExpiredError, pickMedia, type Platform, type PlatformCtx } from './types'

/** Where a webhook's message can be seen, once test() knows the server and channel. */
type Token = { guildId?: string; channelId?: string }

/** The pasted webhook URL, checked to be Discord's own. */
function hook(ctx: PlatformCtx): URL {
  const u = URL.parse((ctx.keys.webhook ?? '').trim())
  const ok =
    u?.protocol === 'https:' &&
    /^((ptb|canary)\.)?discord(app)?\.com$/.test(u.hostname) &&
    /^\/api(\/v\d+)?\/webhooks\/\d+\/[\w-]+\/?$/.test(u.pathname)
  if (!u || !ok)
    throw new AuthExpiredError(
      'Paste the webhook URL from Discord, like https://discord.com/api/webhooks/...',
    )
  return u
}

/** Calls the webhook. Its URL holds the token, so no error or log ever shows it. */
async function call(
  ctx: PlatformCtx,
  init: { method?: string; body?: FormData },
  what = 'Discord',
): Promise<any> {
  const u = hook(ctx)
  if (init.body) u.searchParams.set('wait', 'true') // answer with the message, so we know its id
  let res: Response
  try {
    res = await ctx.fetch(u, { method: init.method ?? 'GET', body: init.body })
  } catch (e) {
    // A network error keeps the address it tried, which holds the token.
    if (e && typeof e === 'object') delete (e as { path?: string }).path
    throw e
  }
  const r: any = await res.json().catch(() => ({}))
  if (res.ok) return r
  if (res.status === 401 || res.status === 404)
    throw new AuthExpiredError(
      'Discord says this webhook no longer exists. Paste a new webhook URL.',
    )
  const err = new ApiError(
    `${what} failed (${res.status}): ${r.message ?? res.statusText}`,
    res.status,
  )
  // Discord says how long to wait, in seconds.
  if (r.retry_after) err.retryAfterMs = Math.ceil(r.retry_after * 1000)
  throw err
}

export const discord: Platform = {
  id: 'discord',
  name: 'Discord',
  short: 'D',
  limit: 2000,
  count: (text) => text.length,
  docs: 'https://support.discord.com/hc/en-us/articles/228383668',
  about: 'Post to a Discord channel through a webhook.',
  hint: 'No review needed. Make a webhook in the channel settings and paste its URL.',
  fields: [
    {
      key: 'webhook',
      label: 'Webhook URL',
      placeholder: 'https://discord.com/api/webhooks/...',
      secret: true,
    },
  ],
  permissions: [
    {
      id: 'webhooks',
      label: 'Manage Webhooks',
      why: 'You need it on the channel to make the webhook. Wingpost itself gets only the webhook.',
      need: 'required',
    },
    {
      id: 'bot',
      label: 'A bot account',
      why: 'Not needed: a webhook can post, and nothing else.',
      need: 'no',
    },
  ],
  guide: () => [
    {
      title: 'Make a webhook',
      text: 'In Discord, open the channel settings (the gear next to the channel), then Integrations, then Webhooks, then New Webhook. Give it the name and picture posts should show.',
      perms: true,
    },
    {
      title: 'Copy the webhook URL',
      text: 'Click Copy Webhook URL and paste it under Paste your keys. For another channel, make a webhook there and add it as another account.',
    },
  ],
  oauth: false,
  threads: 'messages',
  firstComment: false,
  media: { maxImages: 10, video: true, maxImageBytes: 10_000_000 },

  async test(ctx) {
    const w = await call(ctx, {}, 'Discord webhook')
    ctx.saveToken({ guildId: w.guild_id, channelId: w.channel_id } satisfies Token)
    return { id: String(w.id), name: w.name ?? 'Discord webhook' }
  },

  async publish(ctx, parts, _firstComment, progress) {
    const ids = [...progress.done]
    let channel = (ctx.token as Token | undefined)?.channelId
    // Each thread post is the next message.
    for (const [i, part] of parts.entries()) {
      if (ids[i]) continue
      const media = pickMedia(part.media, this.media.maxImages)
      const fd = new FormData()
      fd.set(
        'payload_json',
        JSON.stringify({
          content: part.text,
          attachments: media.map((m, n) => ({
            id: n,
            filename: m.name,
            description: m.alt ? m.alt.slice(0, 1024) : undefined,
          })),
        }),
      )
      for (const [n, m] of media.entries()) fd.set(`files[${n}]`, m.file, m.name)
      progress.sending(i)
      const msg = await call(ctx, { method: 'POST', body: fd }, 'Discord post')
      channel = msg.channel_id ?? channel
      ids[i] = String(msg.id)
      progress.created(i, ids[i])
    }
    const guild = (ctx.token as Token | undefined)?.guildId
    return {
      id: ids[0],
      url:
        guild && channel ? `https://discord.com/channels/${guild}/${channel}/${ids[0]}` : undefined,
      parts: ids,
    }
  },
}
