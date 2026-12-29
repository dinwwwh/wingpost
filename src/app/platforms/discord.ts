import { type Button, buttonsOf, withoutMarkdown } from '../markdown'
import { cut, discordText, titleOf } from './count'
import {
  ApiError,
  AuthExpiredError,
  fileName,
  jsonOrThrow,
  must,
  named,
  PartGoneError,
  peekJson,
  pickMedia,
  type Platform,
  type PlatformCtx,
  SetupError,
  votesOf,
} from './types'

/** Where a webhook's message can be seen, once test() knows the server and channel. */
/** `forum`: the webhook posts in a forum channel, where each post is a thread of its own. */
type Token = { guildId?: string; channelId?: string; forum?: boolean }

/** The pasted webhook URL, checked to be Discord's own. */
function hook(ctx: PlatformCtx): URL {
  const u = URL.parse((ctx.keys.webhook ?? '').trim())
  const ok =
    u?.protocol === 'https:' &&
    /^((ptb|canary)\.)?discord(app)?\.com$/.test(u.hostname) &&
    /^\/api(\/v\d+)?\/webhooks\/\d+\/[\w-]+\/?$/.test(u.pathname)
  if (!u || !ok)
    throw new SetupError(
      'Paste the webhook URL from Discord, like https://discord.com/api/webhooks/...',
    )
  return u
}

/** Calls the webhook: a GET reads it, a POST with `body` posts a message (in `thread`, if set). */
async function call(
  ctx: PlatformCtx,
  what: string,
  body?: FormData,
  thread?: string,
): Promise<any> {
  const u = hook(ctx)
  if (body) u.searchParams.set('wait', 'true') // answer with the message, so we know its id
  if (body) u.searchParams.set('with_components', 'true') // its buttons
  if (thread) u.searchParams.set('thread_id', thread)
  for (let n = 0; ; n++) {
    const res = await ctx.fetch(u, { method: body ? 'POST' : 'GET', body })
    // A forum post deleted on Discord (Unknown Channel), not the webhook: its parts have nowhere to go.
    const gone = res.status === 404 && (await peekJson(res)).code === 10003
    if (gone && thread)
      throw new PartGoneError(
        'The forum post was deleted on Discord, so the rest has nothing to go under. Take Discord off this post, or delete the post.',
      )
    // The thread the webhook URL names (?thread_id=) was deleted: the webhook is still there.
    if (gone && u.searchParams.has('thread_id'))
      throw new SetupError(
        'The Discord thread this webhook URL posts in was deleted. Paste the webhook URL without ?thread_id=, or with another thread.',
      )
    if (res.status === 401 || res.status === 404)
      throw new AuthExpiredError(
        'Discord says this webhook no longer exists. Paste a new webhook URL.',
      )
    // Discord says how long to wait, in seconds: in its JSON, or (Cloudflare's own limit page)
    // only in the header.
    const secs = res.ok
      ? 0
      : Number((await peekJson(res)).retry_after ?? res.headers.get('retry-after') ?? 0)
    const wait = Number.isFinite(secs) ? secs * 1000 : 0
    // A webhook takes 5 messages every 2 seconds: a long thread waits that out here, rather
    // than spending one of the post's tries on every 5 messages. No wait given: not at once again.
    if (res.status === 429 && wait > 0 && wait <= 10_000 && n < 10) {
      await Bun.sleep(wait)
      continue
    }
    return jsonOrThrow(res, what, wait)
  }
}

/** Reads a message, changes it (with `json`) or deletes it. False when it is gone. */
async function onMessage(
  ctx: PlatformCtx,
  what: string,
  method: 'GET' | 'PATCH' | 'DELETE',
  id: string,
  first: string,
  json?: object,
) {
  const u = hook(ctx)
  u.pathname = `${u.pathname.replace(/\/$/, '')}/messages/${id}`
  // In a forum channel each message is in the post's own thread, whose id is its first message's.
  if ((ctx.token as Token | undefined)?.forum) u.searchParams.set('thread_id', first)
  if (json) u.searchParams.set('with_components', 'true')
  const res = await ctx.fetch(u, {
    method,
    ...(json && {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(json),
    }),
  })
  // Unknown Message or Unknown Channel.
  if (res.status === 404 && [10003, 10008].includes((await peekJson(res)).code)) return false
  if (res.status === 401 || res.status === 404)
    throw new AuthExpiredError(
      'Discord says this webhook no longer exists. Paste a new webhook URL.',
    )
  const secs = Number((await peekJson(res)).retry_after ?? 0)
  return (await jsonOrThrow(res, what, Number.isFinite(secs) ? secs * 1000 : 0)) ?? true
}

/** The message arrives without a sound or a push, as one that starts with @silent. */
const SUPPRESS_NOTIFICATIONS = 1 << 12
/** Its links show no preview. */
const SUPPRESS_EMBEDS = 1 << 2
/**
 * Whom a message notifies: the people and roles in it, which are pasted by their id (<@123>, <@&123>).
 * The whole server only when asked for, as the text may be written for every channel.
 */
const pings = (all?: boolean) => ({
  parse: ['users', 'roles', ...(all ? ['everyone'] : [])],
})

/** Its buttons, a row each: links are all that a webhook's buttons can be. */
const under = (buttons: Button[]) =>
  buttons.map(({ words, to }) => ({
    type: 1,
    components: [{ type: 2, style: 5, label: words, url: to }],
  }))

/** What a message says. With a warning: its words, then the text covered until someone clicks it. */
const wordsOf = (text: string, warning?: string) =>
  [
    warning && discordText(warning),
    text.trim() && warning ? `||${discordText(text)}||` : discordText(text),
  ]
    .filter(Boolean)
    .join('\n\n')

export const discord: Platform = {
  id: 'discord',
  name: 'Discord',
  short: 'D',
  limit: 2000,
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
  poll: { options: 10, option: 55, question: 300 },
  warning: 'covers',
  sensitive: true,
  silent: true,
  noCard: true,
  ping: true,
  firstComment: false,
  // Webhooks take up to 10 files of any kind, each up to 20 MiB (since 2026), and 25 MiB in one message.
  media: {
    maxImages: 10,
    mixed: true,
    maxImageBytes: 20_000_000,
    maxVideoBytes: 20_000_000,
    maxTotalBytes: 25_000_000,
    maxAlt: 1024,
  },

  async test(ctx) {
    const w = await call(ctx, 'Discord webhook')
    must(w.channel_id, 'Discord webhook')
    // Still the same channel: it stays known as a forum, so its posts are found to take down.
    const was = ctx.token as Token | undefined
    ctx.saveToken({
      guildId: w.guild_id,
      channelId: w.channel_id,
      forum: was?.channelId === w.channel_id ? was?.forum : undefined,
    } satisfies Token)
    return {
      id: String(w.id),
      name: w.name ?? 'Discord webhook',
      picture: w.avatar ? `https://cdn.discordapp.com/avatars/${w.id}/${w.avatar}.png` : undefined,
    }
  },

  async publish(ctx, parts, progress) {
    const ids = [...progress.done]
    const token = ctx.token as Token | undefined
    // In a forum channel the post opens a forum thread of its own, and the rest goes in it: the
    // thread has its first message's id.
    let thread = token?.forum ? ids[0] : undefined
    let channel = thread ?? token?.channelId
    // Each thread post is the next message.
    for (const [i, part] of parts.entries()) {
      if (ids[i]) continue
      const media = pickMedia(part.media, this.media)
      // Under a warning they would show what it covers.
      const { text, buttons } = buttonsOf(part.text, !part.warning && !part.poll, !media.length)
      const form = (title?: string) => {
        const fd = new FormData()
        fd.set(
          'payload_json',
          JSON.stringify({
            content: wordsOf(part.poll ? part.poll.rest : text, part.warning),
            components: buttons.length ? under(buttons) : undefined,
            poll: part.poll && {
              question: { text: part.poll.question },
              answers: part.poll.options.map((text) => ({ poll_media: { text } })),
              duration: part.poll.days * 24,
            },
            allowed_mentions: pings(part.ping),
            flags:
              (part.silent ? SUPPRESS_NOTIFICATIONS : 0) | (part.noCard ? SUPPRESS_EMBEDS : 0) ||
              undefined,
            thread_name: title,
            attachments: media.map((m, n) => ({
              id: n,
              filename: fileName(m),
              description: m.alt ? cut(m.alt, 1024) : undefined,
              is_spoiler: !!(part.warning || part.sensitive) || undefined,
            })),
          }),
        )
        for (const [n, m] of media.entries()) fd.set(`files[${n}]`, named(m))
        return fd
      }
      progress.sending(i)
      let msg
      try {
        msg = await call(ctx, 'Discord post', form(), thread)
      } catch (e) {
        if (!(e instanceof ApiError) || e.status !== 400 || !/thread_name/.test(e.message)) throw e
        if (!token?.forum) ctx.saveToken({ ...token, forum: true } satisfies Token)
        if (i) {
          // Picked up again with a new webhook, after the first part opened the forum post.
          thread = ids[0]
          msg = await call(ctx, 'Discord post', form(), thread)
        } else {
          // A new forum post needs a title: its first line.
          msg = await call(
            ctx,
            'Discord post',
            form(titleOf(withoutMarkdown(part.warning || part.text)) || 'New post'),
          )
          thread = msg.channel_id
        }
      }
      channel = msg.channel_id ?? channel
      ids[i] = String(msg.id ?? '')
      progress.created(i, ids[i])
    }
    const guild = token?.guildId
    return {
      id: ids[0],
      url:
        guild && channel ? `https://discord.com/channels/${guild}/${channel}/${ids[0]}` : undefined,
    }
  },

  async edit(ctx, { ids: [id], text, warning }) {
    const said = buttonsOf(text, !warning)
    const json = {
      content: wordsOf(said.text, warning),
      components: under(said.buttons),
      allowed_mentions: pings(),
    }
    if (!(await onMessage(ctx, 'Discord edit', 'PATCH', id, id, json)))
      throw new ApiError('The message is gone', 404)
  },

  async remove(ctx, { id, first }) {
    // One deleted on Discord already is done.
    await onMessage(ctx, 'Discord delete', 'DELETE', id, first)
  },

  async votes(ctx, id) {
    const { poll } = await onMessage(ctx, 'Discord poll', 'GET', id, id)
    if (!poll) return null
    // Left out at times, which says nothing about the votes.
    if (!poll.results) throw new ApiError('Discord did not say the votes. Try again soon.', 503)
    const counts = new Map<number, number>(
      poll.results.answer_counts.map((x: any) => [x.id, x.count]),
    )
    return votesOf(poll.answers.map((a: any) => counts.get(a.answer_id) ?? 0))
  },
}
