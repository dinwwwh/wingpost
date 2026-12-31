import { BRAND } from '../../brand'
import { type Button, buttonsOf, marked, styled, withoutMarkdown } from '../markdown'
import { PLAIN } from './count'
import {
  type Account,
  ApiError,
  AuthExpiredError,
  behind,
  type MediaFile,
  named,
  type OnAccount,
  pickMedia,
  type Platform,
  type PlatformCtx,
  pollOf,
  type PublishPart,
  type RemoteReply,
  SetupError,
} from './types'

/** A file on Telegram, up to 20 MB. Its link holds the bot token: it is never told or kept. */
async function file(ctx: PlatformCtx, fileId: string) {
  const f = await bot(ctx, 'getFile', { file_id: fileId })
  const token = ctx.keys.botToken.trim()
  const res = await ctx.fetch(`https://api.telegram.org/file/bot${token}/${f.file_path}`)
  if (!res.ok) throw new Error(`Telegram file failed (${res.status})`)
  return res
}

/** Calls the Bot API. The token is part of the address; ctx.fetch keeps it out of network errors. */
async function bot(
  ctx: PlatformCtx,
  method: string,
  body: Record<string, unknown> | FormData,
  what = 'Telegram',
): Promise<any> {
  const token = (ctx.keys.botToken ?? '').trim()
  if (!/^\d+:[\w-]+$/.test(token))
    throw new SetupError('Paste the bot token from @BotFather, like 123456:ABC-DEF...')
  const res = await ctx.fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    ...(body instanceof FormData
      ? { body }
      : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  })
  const r: any = await res.json().catch(() => ({}))
  if (r.ok) return r.result
  // A success whose answer was cut short may have gone out: not an answer, so nothing is sent again
  // on a guess.
  if (res.ok) throw new Error(`${what}: the answer from Telegram could not be read`)
  if (res.status === 401)
    throw new AuthExpiredError('Telegram rejected the bot token. Paste it again from @BotFather.')
  // A group gets a new id once it grows, or once people can join it by a link.
  const moved = r.parameters?.migrate_to_chat_id
  if (moved && tokenOf(ctx)?.chat) {
    ctx.saveToken({ ...tokenOf(ctx)!, chat: String(moved) } satisfies Token)
    if (body instanceof FormData) body.set('chat_id', String(moved))
    return bot(ctx, method, body instanceof FormData ? body : { ...body, chat_id: moved }, what)
  }
  const msg = String(r.description ?? res.statusText).replace(/^(Bad Request|Forbidden): /, '')
  // Removed from the channel, no longer an admin, or the channel is gone: posts can't go out until
  // that is fixed, so the channel asks for it.
  if (/chat not found/i.test(msg))
    throw new AuthExpiredError(
      'Telegram can’t find it. Check the name, and that the bot is an admin of the channel, or in the group, then Test.',
    )
  if (/thread not found|TOPIC_(CLOSED|DELETED)/i.test(msg))
    throw new AuthExpiredError(
      'The topic was closed or deleted on Telegram. Open it again, or enter the link of another one, then Test.',
    )
  if (method === 'pinChatMessage' && /rights/i.test(msg))
    throw new ApiError(
      'Telegram does not let the bot pin messages. In its admin rights there, turn on Edit messages of others (in a group: Pin messages), and pin this one yourself.',
      403,
    )
  if (res.status === 403 || /need administrator rights|not enough rights/i.test(msg))
    throw new AuthExpiredError(
      `Telegram says the bot can’t post there (${msg}). Add it to the channel as an admin with Post messages on, or to the group, then Test.`,
    )
  const err = new ApiError(`${what} failed (${res.status}): ${msg}`, res.status)
  if (r.parameters?.retry_after) err.retryAfterMs = r.parameters.retry_after * 1000
  throw err
}

/** The channel or group this account posts to, and the others found that the bot can post in. */
type Token = { chat?: string; found: { id: string; name: string }[] }
const tokenOf = (ctx: PlatformCtx) => ctx.token as Token | undefined
const typed = (ctx: PlatformCtx) => (ctx.keys.chat ?? '').trim()

/**
 * Channels the bot is an admin of and groups it is in, as Telegram told it in the last day: a bot cannot list them,
 * and the app does not show a private channel's id. Nothing is marked as read, so another app on
 * this bot misses nothing.
 */
async function look(ctx: PlatformCtx): Promise<Token['found']> {
  const all = new Map((tokenOf(ctx)?.found ?? []).map((x) => [x.id, x]))
  for (const u of await bot(ctx, 'getUpdates', {}, 'Telegram channels')) {
    const { chat, new_chat_member: now } = u.my_chat_member ?? {}
    if (!chat || chat.type === 'private') continue
    if (mayPost(chat, now)) all.set(String(chat.id), { id: String(chat.id), name: chat.title })
    else all.delete(String(chat.id))
  }
  return [...all.values()]
}

/** Whether the bot can post there: in a channel as an admin, in a group as anyone who may write. */
const mayPost = (chat: any, bot: any) =>
  bot.status === 'creator' ||
  (chat.type === 'channel'
    ? bot.status === 'administrator' && bot.can_post_messages !== false
    : bot.status === 'administrator' ||
      (bot.status === 'member' && chat.permissions?.can_send_messages !== false) ||
      (bot.status === 'restricted' && bot.can_send_messages))

/**
 * What was typed, or the channel found, as the Bot API takes it: "@name", "-100123..." or a link, as
 * t.me/name, t.me/c/123 where it is private, and t.me/name/45 for topic 45 of a group.
 */
function place(ctx: PlatformCtx): { chat: string; topic?: number } {
  const c = typed(ctx) || tokenOf(ctx)?.chat || ''
  const link = /^(?:https?:\/\/)?t\.me\/(?:c\/(\d+)|(\w{4,}))(?:\/(\d+))?(?:\/\d+)?\/?$/i.exec(c)
  if (link) {
    const [, id, name, topic] = link
    // The first topic, General, is the group itself.
    return {
      chat: id ? `-100${id}` : `@${name}`,
      topic: Number(topic ?? 1) > 1 ? +topic : undefined,
    }
  }
  if (/^-?\d+$/.test(c)) return { chat: c }
  if (/^@?\w{4,}$/.test(c)) return { chat: c.startsWith('@') ? c : `@${c}` }
  throw new SetupError('Enter the channel or group as @name, or its id like -1001234567890')
}
const chat = (ctx: PlatformCtx) => place(ctx).chat
/** Where a new message goes. */
const into = (ctx: PlatformCtx) => {
  const { chat, topic } = place(ctx)
  return { chat_id: chat, message_thread_id: topic }
}

/**
 * Where a message can be seen: t.me/name/1 for a public channel, t.me/c/123/1 for a private one. In a
 * small private group messages have no link.
 */
function linkOf(m: any) {
  if (m.chat?.username) return `https://t.me/${m.chat.username}/${m.message_id}`
  const [, id] = /^-100(\d+)$/.exec(String(m.chat?.id)) ?? []
  return id && `https://t.me/c/${id}/${m.message_id}`
}

/** Its words, with the address of each linked word after it: other platforms show plain text. */
function plain(m: any): string {
  if (m.rich_message)
    return m.rich_message.blocks
      .map((b: any) => rich(b.text))
      .filter(Boolean)
      .join('\n\n')
  let text: string = m.text ?? m.caption ?? ''
  for (const e of (m.entities ?? m.caption_entities ?? []).toReversed()) {
    if (e.type !== 'text_link') continue
    const end = e.offset + e.length
    const word = text.slice(e.offset, end)
    const said = bare(e.url) === bare(word) ? e.url : `${word} (${e.url})`
    text = text.slice(0, e.offset) + said + text.slice(end)
  }
  return text
}

/** The words as they look, for the others that have bold and links behind words, or `quotes` too. */
function looks(m: any, quotes = false): string {
  if (m.rich_message) return plain(m)
  const text: string = m.text ?? m.caption ?? ''
  const entities: any[] = m.entities ?? m.caption_entities ?? []
  const styles = entities.filter((e) =>
    ['bold', 'italic', 'text_link', ...(quotes ? ['code'] : [])].includes(e.type),
  )
  // Styles may overlap: each piece between two ends looks one way.
  const ends = new Set<number>([0, text.length])
  for (const e of styles) ends.add(e.offset).add(e.offset + e.length)
  for (const { index } of text.matchAll(/\n/g)) ends.add(index).add(index + 1)
  const at = [...ends].toSorted((a, b) => a - b)
  const lines = marked(
    text,
    at.slice(1).flatMap((next, i) => {
      const piece = text.slice(at[i], next)
      const on = (type: string) =>
        styles.find((e: any) => e.type === type && e.offset <= at[i] && e.offset + e.length >= next)
      if (!piece.trim()) return []
      return {
        at: at[i] + piece.search(/\S/),
        end: at[i] + piece.trimEnd().length,
        bold: !!on('bold'),
        italic: !!on('italic'),
        code: !!on('code'),
        to: on('text_link')?.url,
      }
    }),
    true,
  ).split('\n')
  if (!quotes) return lines.join('\n')
  // Marks are within a line: each still stands where it did.
  const line = (before: string) => before.split('\n').length - 1
  const [quoted, code] = [/^(expandable_)?blockquote$/, /^pre$/].map((is) =>
    entities
      .filter((e) => is.test(e.type))
      .map((e) => [
        line(text.slice(0, e.offset)),
        line(text.slice(0, e.offset + e.length).trimEnd()),
      ]),
  )
  for (const [from, to] of quoted)
    for (let i = from; i <= to; i++) lines[i] = `> ${lines[i]}`.trimEnd()
  for (const [from, to] of code) {
    // Lines of code have no marks in them, and are none within a quote.
    if (lines.slice(from, to + 1).some((x) => /^>|```/.test(x))) continue
    lines[from] = `\`\`\`\n${lines[from]}`
    lines[to] += '\n```'
  }
  return lines.join('\n')
}

/** The words of a post laid out with headings, lists or tables: of its paragraphs and headings only. */
const rich = (t: any): string =>
  typeof t === 'string' ? t : Array.isArray(t) ? t.map(rich).join('') : t ? rich(t.text) : ''

const bare = (url: string) => url.replace(/^https?:\/\/(www\.)?|\/$/g, '')

/** The photo or video of a message, also one sent as a file. */
function fileIn(m: any): { id: string; video: boolean } | undefined {
  if (m.photo) return { id: m.photo.at(-1).file_id, video: false }
  const v = m.video ?? m.animation ?? m.video_note
  if (v) return { id: v.file_id, video: true }
  const [, kind] = /^(image|video)\//.exec(m.document?.mime_type) ?? []
  if (kind) return { id: m.document.file_id, video: kind === 'video' }
}

/** One post of the channel: a message, or the messages of an album. */
function postOf(ctx: PlatformCtx, all: any[]): OnAccount {
  const [m] = all
  const files = all.flatMap((x) => fileIn(x) ?? [])
  const covered = all.some(
    (x) =>
      x.has_media_spoiler ||
      (x.entities ?? x.caption_entities)?.some((e: any) => e.type === 'spoiler'),
  )
  const { poll } = m
  const looksOf = (quotes?: boolean) =>
    all
      .map((x) => looks(x, quotes))
      .filter(Boolean)
      .join('\n\n')
  return {
    id: String(m.message_id),
    url: linkOf(m),
    at: new Date(m.date * 1000),
    text: poll ? poll.question : all.map(plain).filter(Boolean).join('\n\n'),
    marked: poll ? undefined : looksOf(),
    quoted: poll ? undefined : looksOf(true),
    files: files.some((f) => f.video)
      ? 'video'
      : files.length > 1
        ? 'photos'
        : files.length
          ? 'photo'
          : undefined,
    has: files.map((f) => ({ get: () => file(ctx, f.id) })),
    warning: covered ? 'Spoiler' : undefined,
    untold: all.some((x) => x.audio || x.voice || (x.document && !fileIn(x)))
      ? 'Its file'
      : m.rich_message
        ? 'Its layout'
        : m.external_reply && 'The post it answers',
    poll:
      poll &&
      pollOf(
        poll.options.map((o: any) => o.text),
        iso(m.date),
        poll.close_date ? iso(poll.close_date) : undefined,
      ),
  }
}
const iso = (seconds: number) => new Date(seconds * 1000).toISOString()

/**
 * A video's size and length, so Telegram shows it in shape and plays it while it loads: over 10 MB
 * it reads neither itself, and shows an empty square of 0:00.
 */
const videoShape = (m: MediaFile) =>
  m.kind === 'video' && m.width && m.height
    ? {
        width: m.width,
        height: m.height,
        duration: m.seconds ? Math.ceil(m.seconds) : undefined,
        supports_streaming: true,
      }
    : {}

/** The pictures of a video: the cover it shows before it plays, and a small one for lists of chats. */
async function stills(m: MediaFile): Promise<[string, Blob][]> {
  if (m.kind !== 'video') return []
  const [cover, small] = await Promise.all([m.still(1280), m.still(320)])
  return cover && small
    ? [
        ['cover', cover],
        ['thumbnail', small],
      ]
    : []
}

type Entity = { type: string; offset: number; length: number; url?: string }
type Words = { text: string; entities?: Entity[] }
/** Its buttons, a row each. Left out, an edit takes them off. */
const under = (buttons: Button[]) =>
  buttons.length > 0
    ? { inline_keyboard: buttons.map(({ words, to }) => [{ text: words, url: to }]) }
    : undefined
/** What a post says. With a warning: its words, then the text covered until someone taps it. */
function wordsOf(text: string, warning?: string): Words {
  const { text: words, styles } = styled(text)
  const { text: all, covers } = behind(words, warning)
  const entities = [
    ...(covers ? [{ type: 'spoiler', ...covers }] : []),
    ...styles.map(({ is, at, length, to }) => ({
      type: is === 'link' ? 'text_link' : is === 'quote' ? 'blockquote' : is,
      offset: at + (covers?.offset ?? 0),
      length,
      url: to,
    })),
  ]
  return { text: all, entities: entities.length ? entities : undefined }
}

const TAGS: Record<string, string> = {
  bold: 'b',
  italic: 'i',
  code: 'code',
  spoiler: 'tg-spoiler',
  text_link: 'a',
}
const safe = (s: string) => Bun.escapeHTML(s)
/**
 * What says it: more than a plain message holds goes as a rich one, which shows the same (in apps
 * from June 2026 on). It has no link card.
 */
function message(words: Words, noCard?: boolean) {
  if (words.text.length <= PLAIN) return { ...words, ...cardOf(words, noCard) }
  const { text, entities = [] } = words
  const line = (from: number, to: number, breaks = '<br>') => {
    const inside = entities.filter(
      (e) => TAGS[e.type] && e.offset < to && e.offset + e.length > from,
    )
    const cuts = [from, to, ...inside.flatMap((e) => [e.offset, e.offset + e.length])]
      .filter((n) => n >= from && n <= to)
      .toSorted((a, b) => a - b)
    let out = ''
    for (const [i, end] of cuts.slice(1).entries()) {
      const start = cuts[i]
      let said = safe(text.slice(start, end)).replaceAll('\n', breaks)
      if (!said) continue
      for (const e of inside)
        if (e.offset <= start && e.offset + e.length >= end)
          said = `<${TAGS[e.type]}${e.url ? ` href="${safe(e.url)}"` : ''}>${said}</${TAGS[e.type]}>`
      out += said
    }
    return out
  }
  let html = ''
  let at = 0
  // One paragraph up to the next quote or code: a message holds no more than 500.
  const upTo = (to: number) => {
    const said = text.slice(at, to)
    const from = at + said.length - said.trimStart().length
    if (said.trim()) html += `<p>${line(from, from + said.trim().length)}</p>`
  }
  for (const e of entities.filter((x) => x.type === 'pre' || x.type === 'blockquote')) {
    upTo(e.offset)
    at = e.offset + e.length
    html +=
      e.type === 'pre'
        ? `<pre>${line(e.offset, at, '\n')}</pre>`
        : `<blockquote>${line(e.offset, at)}</blockquote>`
  }
  upTo(text.length)
  return { rich_message: { html } }
}

/** A message of words only. */
const sendText = (
  ctx: PlatformCtx,
  words: Words,
  buttons: Button[],
  silent?: boolean,
  noCard?: boolean,
) =>
  bot(
    ctx,
    words.text.length > PLAIN ? 'sendRichMessage' : 'sendMessage',
    {
      ...into(ctx),
      ...message(words, noCard),
      disable_notification: silent,
      reply_markup: under(buttons),
    },
    'Telegram post',
  )
/** A covered link gets no card either, which would show what is under it. */
const cardOf = (words: Words, noCard?: boolean) =>
  (noCard || words.entities?.some((x) => x.type === 'spoiler')) && {
    link_preview_options: { is_disabled: true },
  }

/** Sends one file or an album of up to ten, `covered` until tapped, with an optional caption. Returns its messages. */
async function sendMedia(
  ctx: PlatformCtx,
  media: MediaFile[],
  covered: boolean,
  { silent, textAbove }: Pick<PublishPart, 'silent' | 'textAbove'>,
  caption?: Words,
  buttons: Button[] = [],
): Promise<any[]> {
  const fd = new FormData()
  for (const [k, v] of Object.entries(into(ctx))) if (v) fd.set(k, String(v))
  if (silent) fd.set('disable_notification', 'true')
  if (media.length === 1) {
    const m = media[0]
    // A GIF sent as a photo stops moving; on its own it can go as an animation.
    const [field, method] =
      m.kind === 'video'
        ? ['video', 'sendVideo']
        : m.mime === 'image/gif'
          ? ['animation', 'sendAnimation']
          : ['photo', 'sendPhoto']
    fd.set(field, named(m))
    for (const [k, v] of Object.entries(videoShape(m))) if (v) fd.set(k, String(v))
    for (const [k, still] of await stills(m)) fd.set(k, still, `${k}.jpg`)
    if (covered) fd.set('has_spoiler', 'true')
    if (textAbove) fd.set('show_caption_above_media', 'true')
    if (caption?.text) fd.set('caption', caption.text)
    if (caption?.entities) fd.set('caption_entities', JSON.stringify(caption.entities))
    if (buttons.length) fd.set('reply_markup', JSON.stringify(under(buttons)))
    return [await bot(ctx, method, fd, 'Telegram post')]
  }
  const all = await Promise.all(media.map(stills))
  fd.set(
    'media',
    JSON.stringify(
      media.map((m, i) => ({
        type: m.kind === 'video' ? 'video' : 'photo',
        media: `attach://f${i}`,
        ...(i === 0 && {
          caption: caption?.text || undefined,
          caption_entities: caption?.entities,
        }),
        has_spoiler: covered || undefined,
        show_caption_above_media: textAbove,
        ...videoShape(m),
        ...Object.fromEntries(all[i].map(([k]) => [k, `attach://${k}${i}`])),
      })),
    ),
  )
  for (const [i, m] of media.entries()) fd.set(`f${i}`, named(m))
  for (const [i, s] of all.entries())
    for (const [k, still] of s) fd.set(`${k}${i}`, still, `${k}.jpg`)
  return bot(ctx, 'sendMediaGroup', fd, 'Telegram post')
}

/** A plain paper-coloured square that stands in for a post too old to delete, captioned "Removed". */
const removed = () =>
  new Bun.Image(
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mP48v4ZAAWkAsqfCjKJAAAAAElFTkSuQmCC',
      'base64',
    ),
  )
    .resize(640, 640, { fit: 'fill' })
    .png()
    .blob()

/**
 * Takes down one message: deleted while Telegram lets a bot (48 hours), else its words and files
 * are replaced by a plain picture saying "Removed".
 */
async function removeMessage(ctx: PlatformCtx, id: string): Promise<boolean> {
  const to = { chat_id: chat(ctx), message_id: Number(id) }
  try {
    await bot(ctx, 'deleteMessage', to, 'Telegram delete')
    return false
  } catch (e) {
    // Deleted already.
    if (e instanceof ApiError && /not found/i.test(e.message)) return false
    if (!(e instanceof ApiError && /can.t be deleted/i.test(e.message))) throw e
  }
  const fd = new FormData()
  fd.set('chat_id', to.chat_id)
  fd.set('message_id', id)
  fd.set('media', JSON.stringify({ type: 'photo', media: 'attach://removed', caption: 'Removed' }))
  fd.set('removed', new File([await removed()], 'removed.png', { type: 'image/png' }))
  try {
    await bot(ctx, 'editMessageMedia', fd, 'Telegram delete')
  } catch (e) {
    // Deleted meanwhile: nothing to replace.
    if (e instanceof ApiError && /not found/i.test(e.message)) return false
    // Replaced on an earlier try.
    if (!(e instanceof ApiError && /not modified/i.test(e.message))) throw e
  }
  return true
}

/** The bot's own id, which its token starts with. */
const botId = (ctx: PlatformCtx) => Number(ctx.keys.botToken.split(':')[0])

/** What the bot was told in the last day. Nothing is marked as read, so others on it miss nothing. */
const told = (ctx: PlatformCtx, what: string): Promise<any[]> =>
  bot(ctx, 'getUpdates', {}, what).catch((e) => {
    throw e instanceof ApiError && e.status === 409
      ? new Error(
          `Another app reads this bot’s messages, so ${BRAND.name} cannot. Give ${BRAND.name} a bot of its own.`,
        )
      : e
  })

/**
 * Where people answer: the group itself, or the discussion group of a channel (which holds the
 * comments), when the bot is in it.
 */
async function talkIn(ctx: PlatformCtx) {
  const here = await bot(ctx, 'getChat', { chat_id: chat(ctx) })
  if (here.type !== 'channel') return { here, group: here.id }
  const group = here.linked_chat_id
  const me =
    group &&
    (await bot(ctx, 'getChatMember', { chat_id: group, user_id: botId(ctx) }).catch((e) => {
      // Telegram knows of no such group: the bot was never in it.
      if (e instanceof SetupError || (e instanceof ApiError && e.status === 400)) return undefined
      throw e
    }))
  return { here, group: me && !['left', 'kicked'].includes(me.status) ? group : undefined }
}

/** Messages in a group that stand for a post, as "group/number", and the first message of that post. */
type Copies = Record<string, number>
const newest = (copies: Copies) => Object.fromEntries(Object.entries(copies).slice(-1000))

/** A message by its number, with its chat in front where that is not where the posts go. */
const idOf = (ctx: PlatformCtx, m: any) =>
  [String(m.chat.id), `@${m.chat.username}`.toLowerCase()].includes(chat(ctx).toLowerCase())
    ? String(m.message_id)
    : `${m.chat.id}/${m.message_id}`

/** Does something with a message people wrote, or an answer to one, by what `idOf` gave. */
async function onMessage(ctx: PlatformCtx, method: string, id: string, more: object, what: string) {
  const [n, group = chat(ctx)] = id.split('/').toReversed()
  const answers = 'text' in more
  const to = { message_id: Number(n) }
  const body = { chat_id: group, ...(answers ? { reply_parameters: to } : to), ...more }
  return bot(ctx, method, body, what).catch((e) => {
    // Posts still go out: only the discussion group turned the bot down.
    if (id.includes('/') && e instanceof AuthExpiredError && !/token/.test(e.message))
      throw new ApiError(
        'Telegram does not let the bot do that in the discussion group. Make it an admin there.',
        403,
      )
    throw e
  })
}

/** That the bot can post in the channel, and what the channel is. */
async function check(ctx: PlatformCtx): Promise<Account> {
  const me = await bot(ctx, 'getMe', {}, 'Telegram sign-in')
  const c = await bot(ctx, 'getChat', { chat_id: chat(ctx) }, 'Telegram channel')
  const member = await bot(ctx, 'getChatMember', { chat_id: c.id, user_id: me.id })
  if (!mayPost(c, member))
    throw new ApiError(
      c.type === 'channel'
        ? `@${me.username} is not an admin that can post in ${c.title}. Add it under Administrators with Post messages on.`
        : `@${me.username} cannot write in the group ${c.title}. Add it to the group; where members may not write, make it an admin.`,
      403,
    )
  const { topic } = place(ctx)
  if (topic && !c.is_forum)
    throw new SetupError(`${c.title} has no topics. Leave out the number at the end of its link.`)
  // Telegram tells a bot nothing about a topic, only whether it is there.
  if (topic) await bot(ctx, 'sendChatAction', { ...into(ctx), action: 'typing' })
  return {
    id: topic ? `${c.id}/${topic}` : String(c.id),
    name: topic ? `${c.title} (topic ${topic})` : c.title,
    handle: c.username ? `@${c.username}` : undefined,
    picture: c.photo
      ? await file(ctx, c.photo.small_file_id)
          .then((r) => r.blob())
          .catch(() => undefined)
      : undefined,
  }
}

export const telegram: Platform = {
  id: 'telegram',
  name: 'Telegram',
  short: 'T',
  limit: 32_768,
  commentLimit: PLAIN,
  about: 'Post to a Telegram channel or group through your own bot.',
  hint: 'No review needed. Make a bot with @BotFather, add it to your channel as an admin that can post, or to your group, and paste its token. The channel or group is then found.',
  fields: [
    {
      key: 'botToken',
      label: 'Bot token',
      placeholder: '123456:ABC-DEF...',
      secret: true,
      app: true,
    },
    {
      key: 'chat',
      label: 'Channel or group (if it is not found)',
      placeholder: '@mychannel',
      secret: false,
      loose: true,
      optional: true,
    },
  ],
  permissions: [
    {
      id: 'post',
      label: 'Post messages',
      why: 'The admin right the bot needs to publish in the channel.',
      need: 'required',
    },
    {
      id: 'pin',
      label: 'Edit messages of others',
      why: 'Telegram lets a bot pin posts in a channel only with this. Leave it off if you never pin.',
      need: 'optional',
    },
    {
      id: 'other',
      label: 'Delete messages of others, add admins and the other admin rights',
      why: 'Post messages is enough to post, and to delete or replace its own posts. Leave them off.',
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
      title: 'Add the bot to your channel or group',
      text: 'Open the channel, then Administrators, then Add Admin, and pick your bot. Leave only Post messages on, and Edit messages of others if it is to pin posts. In a group, add it as a member: it posts there under its own name.',
      perms: true,
    },
    {
      title: 'Paste the token',
      text: 'Paste the bot token, then Test: Wingpost finds the channel or group. It can do so for a day after you add the bot; later, enter it as @name. For one topic of a group, enter the link of the topic. One bot can post to several: add each as another account.',
    },
    {
      title: 'Read the comments too',
      text: 'Does the channel have a discussion group? Add the bot there as an admin too, and its comments come to your Inbox.',
    },
  ],
  oauth: false,
  threads: false,
  poll: { options: 12, option: 100, question: 300, rest: 1024 },
  covers: true,
  warning: 'covers',
  sensitive: true,
  silent: true,
  noCard: true,
  textAbove: true,
  firstComment: false,
  // Bots can upload photos up to 10 MB and other files (a GIF, sent as an animation, too) up to
  // 50 MB; a photo's width and height add up to at most 10000 px, one at most 20 times the other.
  // An album takes no animation, so a GIF goes alone (as one) or it would show still.
  media: {
    maxImages: 10,
    mixed: true,
    gifAlone: true,
    maxImageBytes: 10_000_000,
    maxGifBytes: 50_000_000,
    maxSide: 5000,
    aspect: ['1:20', '20:1'],
    maxVideoBytes: 50_000_000,
    // Telegram plays MP4 (a MOV is MP4 inside); a WebM would go as a file to download.
    videoTypes: ['video/mp4', 'video/quicktime'],
    caption: 1024,
  },

  addAnother: 'add the bot to the other channel first, then test again',

  async test(ctx) {
    if (typed(ctx)) return check(ctx)
    const was = tokenOf(ctx)?.chat
    const found = await look(ctx).catch((e) => {
      // The one found before still works, whatever keeps the bot from looking for more.
      if (was) return tokenOf(ctx)!.found
      throw e instanceof ApiError && e.status === 409
        ? new SetupError(
            'Another app reads this bot’s messages, so its channels cannot be found. Enter the channel or group as @name.',
          )
        : e
    })
    const at = was ?? found[0]?.id
    if (!at)
      throw new SetupError(
        `The bot is in no channel or group ${BRAND.name} can see. Add it to your channel as an admin, or to your group, then test again. If you added it over a day ago, enter the channel or group as @name, or take the bot out and add it again.`,
      )
    ctx.saveToken({ chat: at, found } satisfies Token)
    return check(ctx)
  },

  choices(ctx) {
    const found = tokenOf(ctx)?.found ?? []
    return !typed(ctx) && found.length > 1 ? found : []
  },

  async choose(ctx, id) {
    ctx.saveToken({ chat: id, found: tokenOf(ctx)?.found ?? [] } satisfies Token)
    return check(ctx)
  },

  async publish(ctx, parts, progress) {
    // No threads here: the thread comes joined into the one part.
    const { poll, warning, sensitive, silent, noCard } = parts[0]
    const media = pickMedia(parts[0].media, this.media)
    // An album can have no buttons, and under a warning they would show what it covers.
    const said = (can: boolean) => {
      const { text, buttons } = buttonsOf(parts[0].text, can && !warning, !media.length)
      return { words: wordsOf(text, warning), buttons }
    }
    // Item 0: the files (with the text as caption when it fits) or the text. Item 1: longer text.
    const apart = media.length > 0 && said(true).words.text.length > this.media.caption!
    const { words, buttons } = said(apart || media.length < 2)
    const ids = [...progress.done]
    let first: any = null
    if (!ids[0]) {
      progress.sending(0)
      const sent = media.length
        ? await sendMedia(
            ctx,
            media,
            !!(warning || sensitive),
            parts[0],
            apart ? undefined : words,
            apart ? [] : buttons,
          )
        : poll
          ? [
              await bot(
                ctx,
                'sendPoll',
                {
                  ...into(ctx),
                  question: poll.question,
                  description: withoutMarkdown(poll.rest) || undefined,
                  options: poll.options.map((text) => ({ text })),
                  open_period: poll.days * 86400,
                  disable_notification: silent,
                },
                'Telegram poll',
              ),
            ]
          : [await sendText(ctx, words, buttons, silent, noCard)]
      first = sent[0]
      // An album is a message per file: all are kept, to take them all down.
      ids[0] = sent.map((m) => m.message_id).join(',')
      // In a group, people can answer any of its photos.
      if (sent.length > 1 && first.chat.type !== 'channel') {
        const copies = ctx.memo.get<Copies>() ?? {}
        for (const m of sent) copies[`${m.chat.id}/${m.message_id}`] = first.message_id
        ctx.memo.set(newest(copies))
      }
      // Nothing is left to say, kept in the same write: a try after this one says it no second time.
      if (!apart) progress.done[1] = ids[1] = ''
      progress.created(0, ids[0])
    }
    // Once the files are out without the text (an earlier try), the text goes on its own, even if
    // an edit since made it short enough for a caption, or took the files off.
    if (words.text && ids[1] === undefined) {
      progress.sending(1)
      const m = await sendText(ctx, words, buttons, silent, noCard)
      first ??= m
      ids[1] = String(m.message_id)
      progress.created(1, ids[1])
    }
    // Nothing sent this time (the rest was taken off): the link comes from the channel's name or id.
    const to = chat(ctx)
    const where = first?.chat ?? (to.startsWith('@') ? { username: to.slice(1) } : { id: to })
    return { id: ids[0], url: linkOf({ chat: where, message_id: ids[0].split(',')[0] }) }
  },

  // Told of the post already: nobody is told again.
  pin: (ctx, id) =>
    bot(
      ctx,
      'pinChatMessage',
      { chat_id: chat(ctx), message_id: Number(id.split(',')[0]), disable_notification: true },
      'Telegram pin',
    ),

  async edit(ctx, { ids, text, warning, noCard, textAbove }) {
    // A long text went out after the files, as a message of its own.
    const to = { chat_id: chat(ctx), message_id: Number((ids[1] || ids[0]).split(',')[0]) }
    const has = (e: unknown, what: RegExp) => e instanceof ApiError && what.test(e.message)
    const album = !ids[1] && ids[0].includes(',')
    const { text: said, buttons } = buttonsOf(text, !album && !warning)
    const words = wordsOf(said, warning)
    const reply_markup = under(buttons)
    await bot(
      ctx,
      'editMessageText',
      { ...to, ...message(words, noCard), reply_markup },
      'Telegram edit',
    )
      .catch((e) => {
        // The words under a photo or video.
        if (!has(e, /no text in the message/i)) throw e
        const caption = {
          caption: words.text,
          caption_entities: words.entities,
          show_caption_above_media: textAbove,
          reply_markup,
        }
        return bot(ctx, 'editMessageCaption', { ...to, ...caption }, 'Telegram edit')
      })
      .catch((e) => {
        if (has(e, /not modified/i)) return
        if (has(e, /not found/i)) e.status = 404
        if (has(e, /caption.*too.long/i))
          throw new ApiError(
            `Telegram takes up to ${this.media.caption} characters under a photo or video.`,
            400,
          )
        throw e
      })
  },

  /**
   * What people post in the channel; what a bot posts it is not told. Of more than 100 messages a
   * day the later ones come later: asking past those would take them from others on this bot.
   */
  async newPosts(ctx) {
    const all = await told(ctx, 'Telegram posts')
    const here = chat(ctx).toLowerCase()
    const posts = new Map<number, any>()
    for (const { channel_post: made, edited_channel_post: edited } of all) {
      const m = made ?? edited
      if (!m || ![String(m.chat.id), `@${m.chat.username}`.toLowerCase()].includes(here)) continue
      // As it was last changed.
      if (made || posts.has(m.message_id)) posts.set(m.message_id, m)
    }
    // A bot is not told what people write in a group.
    if (!posts.size && (await bot(ctx, 'getChat', { chat_id: chat(ctx) })).type !== 'channel')
      throw new Error('New posts can come from a Telegram channel, not from a group.')
    const albums = Map.groupBy(posts.values(), (m) => m.media_group_id ?? m.message_id)
    return (
      [...albums.values()]
        // Someone else's post shared. And one just made, of whose album more may come: next time.
        .filter(([m]) => !m.forward_origin && m.date * 1000 < Date.now() - 60_000)
        .map((all) => postOf(ctx, all))
        // Stickers, places, a new name of the channel.
        .filter((x) => x.text || x.files)
        .toReversed()
    )
  },

  inboxNote:
    'Comments come from the channel’s discussion group, once the bot is an admin there too. Your answers go out under the bot’s name.',

  /**
   * Comments under the posts of a channel, or answers to the bot's messages in a group. Telegram
   * keeps them for a day; those of the last day are read each time, so a changed one is seen too.
   */
  async fetchReplies(ctx) {
    const { here, group } = await talkIn(ctx)
    if (!group) return []
    const me = botId(ctx)
    const all = await told(ctx, 'Telegram comments')
    // Telegram puts a copy of each post in the discussion group; its comments answer that copy.
    const copies = ctx.memo.get<Copies>() ?? {}
    const postAt = (n: number | undefined) => copies[`${group}/${n}`]
    const copied = (m: any) =>
      m?.is_automatic_forward && m.forward_origin?.chat?.id === here.id
        ? m.forward_origin.message_id
        : undefined
    const known = Object.keys(copies).length
    const { topic } = place(ctx)
    const out = new Map<number, RemoteReply>()
    for (const { message, edited_message } of all) {
      const m = message ?? edited_message
      if (m?.chat.id !== group) continue
      // Another topic of the group may be an account of its own.
      if (here.is_forum && topic !== (m.is_topic_message ? m.message_thread_id : undefined))
        continue
      const to = m.reply_to_message
      for (const x of [m, to]) if (copied(x)) copies[`${group}/${x.message_id}`] = copied(x)
      const post =
        postAt(m.message_thread_id) ??
        copied(to) ??
        (here.id === group && to?.from?.id === me
          ? (postAt(to.message_id) ?? to.message_id)
          : undefined)
      // Other talk in the group, and what the channel or an admin without a name writes there.
      if (!post && to?.from?.id !== me) continue
      if (m.from?.id === me || [here.id, group].includes(m.sender_chat?.id)) continue
      const who = m.sender_chat ?? m.from
      const file = fileIn(m)
      const id = idOf(ctx, m)
      out.set(m.message_id, {
        remoteId: id,
        threadKey: `telegram:${id}`,
        // An answer to the bot, or to a message of their own, goes on with that conversation.
        postRemoteId:
          to && !copied(to) && !postAt(to.message_id) && [me, m.from?.id].includes(to.from?.id)
            ? idOf(ctx, to)
            : String(post),
        authorName: who.title ?? [who.first_name, who.last_name].filter(Boolean).join(' '),
        authorHandle: who.username && `@${who.username}`,
        text: m.sticker?.emoji ?? plain(m),
        createdAt: new Date(m.date * 1000),
        replyRef: id,
        url: linkOf(m),
        files: file && [{ kind: file.video ? 'video' : 'photo' }],
      })
    }
    if (Object.keys(copies).length > known) ctx.memo.set(newest(copies))
    return [...out.values()]
  },

  async reply(ctx, ref, text) {
    const m = await onMessage(ctx, 'sendMessage', ref, { text }, 'Telegram reply')
    return { id: idOf(ctx, m) }
  },

  async like(ctx, { ref }, on) {
    const reaction = on ? [{ type: 'emoji', emoji: '❤' }] : []
    await onMessage(ctx, 'setMessageReaction', ref, { reaction }, 'Telegram like')
  },

  async removeReply(ctx, id) {
    await onMessage(ctx, 'deleteMessage', id, {}, 'Telegram delete').catch((e) => {
      // Deleted already.
      if (!(e instanceof ApiError && /not found/i.test(e.message))) throw e
    })
  },

  followers: (ctx) =>
    bot(ctx, 'getChatMemberCount', { chat_id: chat(ctx) }, 'Telegram subscribers'),

  async remove(ctx, { id }) {
    let replaced = false
    for (const m of id.split(',').toReversed()) if (await removeMessage(ctx, m)) replaced = true
    if (replaced) return 'replaced'
  },
}
