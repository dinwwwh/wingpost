import {
  ApiError,
  AuthExpiredError,
  type MediaFile,
  pickMedia,
  type Platform,
  type PlatformCtx,
} from './types'

/** A caption under images or video holds this much; longer text goes in its own message after them. */
const CAPTION = 1024

/** Calls the Bot API. The bot token is part of the address, so no error or log ever shows it. */
async function bot(
  ctx: PlatformCtx,
  method: string,
  body: Record<string, unknown> | FormData,
  what = 'Telegram',
): Promise<any> {
  const token = (ctx.keys.botToken ?? '').trim()
  if (!/^\d+:[\w-]+$/.test(token))
    throw new AuthExpiredError('Paste the bot token from @BotFather, like 123456:ABC-DEF...')
  let res: Response
  try {
    res = await ctx.fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      ...(body instanceof FormData
        ? { body }
        : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    })
  } catch (e) {
    // A network error keeps the address it tried, which holds the token.
    if (e && typeof e === 'object') delete (e as { path?: string }).path
    throw e
  }
  const r: any = await res.json().catch(() => ({}))
  if (r.ok) return r.result
  if (res.status === 401)
    throw new AuthExpiredError('Telegram rejected the bot token. Paste it again from @BotFather.')
  const msg = String(r.description ?? res.statusText).replace(/^(Bad Request|Forbidden): /, '')
  const err = new ApiError(`${what} failed (${res.status}): ${msg}`, res.status)
  if (r.parameters?.retry_after) err.retryAfterMs = r.parameters.retry_after * 1000
  throw err
}

/** "@name", "t.me/name" or "-100123..." as the chat id the Bot API takes. */
function chat(ctx: PlatformCtx): string {
  const c = (ctx.keys.chat ?? '').trim().replace(/^(https?:\/\/)?t\.me\//i, '')
  if (/^-?\d+$/.test(c)) return c
  if (/^@?\w{4,}$/.test(c)) return c.startsWith('@') ? c : `@${c}`
  throw new AuthExpiredError('Enter the channel as @name, or its id like -1001234567890')
}

/** Where a message can be seen: t.me/name/1 for a public channel, t.me/c/123/1 for a private one. */
const linkOf = (m: any) =>
  m.chat?.username
    ? `https://t.me/${m.chat.username}/${m.message_id}`
    : `https://t.me/c/${String(m.chat?.id ?? '').replace(/^-100/, '')}/${m.message_id}`

/** Sends one file or an album of up to ten, with an optional caption. Returns the first message. */
async function sendMedia(ctx: PlatformCtx, media: MediaFile[], caption?: string): Promise<any> {
  const fd = new FormData()
  fd.set('chat_id', chat(ctx))
  if (media.length === 1) {
    const m = media[0]
    const field = m.kind === 'video' ? 'video' : 'photo'
    fd.set(field, m.file, m.name)
    if (caption) fd.set('caption', caption)
    return bot(ctx, m.kind === 'video' ? 'sendVideo' : 'sendPhoto', fd, 'Telegram post')
  }
  fd.set(
    'media',
    JSON.stringify(
      media.map((m, i) => ({
        type: m.kind === 'video' ? 'video' : 'photo',
        media: `attach://f${i}`,
        caption: i === 0 ? caption : undefined,
      })),
    ),
  )
  for (const [i, m] of media.entries()) fd.set(`f${i}`, m.file, m.name)
  return (await bot(ctx, 'sendMediaGroup', fd, 'Telegram post'))[0]
}

export const telegram: Platform = {
  id: 'telegram',
  name: 'Telegram',
  short: 'T',
  limit: 4096,
  // Telegram counts UTF-16 code units, as JavaScript does.
  count: (text) => text.length,
  docs: 'https://core.telegram.org/bots/features#botfather',
  about: 'Post to a Telegram channel through your own bot.',
  hint: 'No review needed. Make a bot with @BotFather, add it to your channel as an admin that can post, and paste its token.',
  fields: [
    {
      key: 'botToken',
      label: 'Bot token',
      placeholder: '123456:ABC-DEF...',
      secret: true,
      app: true,
    },
    { key: 'chat', label: 'Channel', placeholder: '@mychannel', secret: false },
  ],
  permissions: [
    {
      id: 'post',
      label: 'Post messages',
      why: 'The admin right the bot needs to publish in the channel.',
      need: 'required',
    },
    {
      id: 'other',
      label: 'Edit or delete messages, add admins and the other admin rights',
      why: 'Wingpost only posts. Leave them off.',
      need: 'no',
    },
  ],
  guide: () => [
    {
      title: 'Make a bot',
      text: 'In Telegram, open @BotFather and send /newbot. Pick any name and a username ending in bot. BotFather answers with the bot token: copy it.',
      link: { href: 'https://t.me/BotFather', label: 'Open @BotFather' },
      copy: { label: 'Command', value: '/newbot' },
    },
    {
      title: 'Add the bot to your channel',
      text: 'Open the channel, then Administrators, then Add Admin, and pick your bot. Leave only Post messages on.',
      perms: true,
    },
    {
      title: 'Paste the token and the channel',
      text: 'Paste the bot token, and the channel as @name (a private channel: its id, like -1001234567890). One bot can post to several channels: add each as another account.',
    },
  ],
  oauth: false,
  threads: false,
  firstComment: false,
  media: { maxImages: 10, video: true, maxImageBytes: 10_000_000 },

  async test(ctx) {
    const me = await bot(ctx, 'getMe', {}, 'Telegram sign-in')
    const c = await bot(ctx, 'getChat', { chat_id: chat(ctx) }, 'Telegram channel')
    const member = await bot(ctx, 'getChatMember', { chat_id: c.id, user_id: me.id })
    const canPost =
      member.status === 'creator' ||
      (member.status === 'administrator' && member.can_post_messages !== false)
    if (!canPost)
      throw new ApiError(
        `@${me.username} is not an admin that can post in ${c.title}. Add it under Administrators with Post messages on.`,
        403,
      )
    return { id: String(c.id), name: c.title, handle: c.username ? `@${c.username}` : undefined }
  },

  async publish(ctx, parts, _firstComment, progress) {
    const text = parts
      .map((p) => p.text)
      .filter(Boolean)
      .join('\n\n')
    const media = pickMedia(
      parts.flatMap((p) => p.media),
      this.media.maxImages,
    )
    // Item 0: the files (with the text as caption when it fits) or the text. Item 1: longer text.
    const caption = text.length <= CAPTION
    const ids = [...progress.done]
    let first: any = null
    if (!ids[0]) {
      progress.sending(0)
      first = media.length
        ? await sendMedia(ctx, media, caption ? text : undefined)
        : await bot(ctx, 'sendMessage', { chat_id: chat(ctx), text }, 'Telegram post')
      ids[0] = String(first.message_id)
      progress.created(0, ids[0])
    }
    if (media.length && !caption && text && !ids[1]) {
      progress.sending(1)
      const m = await bot(ctx, 'sendMessage', { chat_id: chat(ctx), text }, 'Telegram post')
      first ??= m
      ids[1] = String(m.message_id)
      progress.created(1, ids[1])
    }
    return {
      id: ids[0],
      url: first ? linkOf({ ...first, message_id: ids[0] }) : undefined,
      parts: ids,
    }
  },
}
