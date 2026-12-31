import { BRAND } from '../../brand'
import { type Style, styled, withoutMarkdown } from '../markdown'
import { cut, LINK_RE } from './count'
import {
  type Account,
  ApiError,
  AuthExpiredError,
  fileName,
  jsonOrThrow,
  type MediaFile,
  must,
  pickMedia,
  type Platform,
  type PlatformCtx,
  pollWait,
  SetupError,
} from './types'

/** What the app may do: post, with files, know which channels it is in, and pin its posts. */
const SCOPES = [
  'chat:write',
  'files:write',
  'files:read',
  'channels:read',
  'groups:read',
  'pins:write',
]
/** Opens Slack's page for a new app with all of it filled in. */
const NEW_APP = `https://api.slack.com/apps?${new URLSearchParams({
  new_app: '1',
  manifest_json: JSON.stringify({
    display_information: { name: BRAND.name, description: 'Posts what you schedule.' },
    features: { bot_user: { display_name: BRAND.name, always_online: false } },
    oauth_config: { scopes: { bot: SCOPES } },
    settings: { org_deploy_enabled: false, token_rotation_enabled: false },
  }),
})}`

const INVITE = `/invite @${BRAND.name}`
const OUT = `The app can’t post in this Slack channel any more. In the channel, type ${INVITE}, then Test.`
const NO_TOKEN = [
  'invalid_auth',
  'not_authed',
  'token_revoked',
  'token_expired',
  'account_inactive',
]
const NOT_THERE = ['not_in_channel', 'channel_not_found']
/** Faults of Slack's own, which it answers with status 200. */
const BUSY = ['internal_error', 'fatal_error', 'service_unavailable', 'request_timeout']
const SAYS: Record<string, string> = {
  is_archived: 'This Slack channel is archived. Pick another one, or bring it back in Slack.',
  restricted_action: 'Slack’s settings let no app post in this channel. An admin can change that.',
  file_uploads_disabled: 'This Slack workspace takes no files.',
  storage_limit_reached: 'This Slack workspace has no room left for files.',
  edit_window_closed: 'The settings of this Slack workspace do not let messages be changed now.',
}

/** Calls the Web API. It answers 200 for an error too, and names it. `fine`: errors that are none here. */
async function api(
  ctx: PlatformCtx,
  method: string,
  args: Record<string, string | number | boolean | object | undefined> = {},
  { what = 'Slack', fine = [] }: { what?: string; fine?: string[] } = {},
): Promise<any> {
  const token = (ctx.keys.botToken ?? '').trim()
  if (!/^xoxb-[\w-]+$/.test(token))
    throw new SetupError('Paste the Bot User OAuth Token of your Slack app. It starts with xoxb-')
  const body = new URLSearchParams()
  for (const [k, v] of Object.entries(args))
    if (v !== undefined) body.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v))
  const res = await ctx.fetch(`https://slack.com/api/${method}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body,
  })
  const r = await jsonOrThrow(res, what)
  if (r.ok || fine.includes(r.error)) return r
  const error = String(must(r.error, what))
  if (NO_TOKEN.includes(error))
    throw new AuthExpiredError('Slack rejected the bot token. Paste the one your app has now.')
  if (error === 'missing_scope')
    throw new AuthExpiredError(
      `The Slack app lacks a permission: ${r.needed}. Add it under OAuth & Permissions, then install the app again.`,
    )
  if (NOT_THERE.includes(error)) throw new AuthExpiredError(OUT)
  const says = SAYS[error.startsWith('restricted_action') ? 'restricted_action' : error]
  throw new ApiError(says ?? `${what} failed: ${error}`, BUSY.includes(error) ? 500 : 400)
}

type Channel = { id: string; name: string }
/** The channel this account posts to, those the app is in, and where the workspace is. */
type Token = { chat?: string; found: Channel[] }
const tokenOf = (ctx: PlatformCtx) => ctx.token as Token | undefined

/** The channels someone invited the app to. */
async function channels(ctx: PlatformCtx) {
  const found: Channel[] = []
  let cursor: string | undefined
  // A workspace can have thousands: those of an app are a handful.
  for (let page = 0; page < 10; page++) {
    const r = await api(ctx, 'users.conversations', {
      types: 'public_channel,private_channel',
      exclude_archived: true,
      limit: 200,
      cursor,
    })
    for (const c of r.channels) found.push({ id: c.id, name: `#${c.name}` })
    cursor = r.response_metadata?.next_cursor
    if (!cursor) break
  }
  return found
}

/** Posts go to this channel from now on. */
async function use(ctx: PlatformCtx, chat: string, found: Channel[]): Promise<Account> {
  ctx.saveToken({ chat, found } satisfies Token)
  const at = found.find((c) => c.id === chat)
  if (!at) throw new AuthExpiredError(OUT)
  return { id: chat, name: at.name }
}

/** The words of a stretch, each with how it looks: links stand out by themselves in no block. */
function inline(words: string, styles: Style[], from: number, to: number) {
  const ends = styles.flatMap((x) => [x.at, x.at + x.length])
  const cuts = [...new Set([from, to, ...ends])]
    .filter((x) => x >= from && x <= to)
    .toSorted((a, b) => a - b)
  return cuts.slice(0, -1).flatMap((at, i) => {
    const on = styles.filter((x) => x.at <= at && at < x.at + x.length)
    const is = (what: Style['is']) => on.some((x) => x.is === what) || undefined
    const style = { bold: is('bold'), italic: is('italic'), code: is('code') }
    const looks = Object.values(style).some(Boolean) && { style }
    const said = words.slice(at, cuts[i + 1])
    const url = on.find((x) => x.is === 'link')?.to
    if (url) return [{ type: 'link', url, text: said, ...looks }]
    if (is('code')) return [{ type: 'text', text: said, ...looks }]
    const out: object[] = []
    let last = 0
    for (const m of said.matchAll(LINK_RE)) {
      if (m.index > last) out.push({ type: 'text', text: said.slice(last, m.index), ...looks })
      out.push({ type: 'link', url: m[0], ...looks })
      last = m.index + m[0].length
    }
    if (last < said.length) out.push({ type: 'text', text: said.slice(last), ...looks })
    return out
  })
}

/** A text as Slack's own app writes it down, so nothing in it is taken for a mark. */
function blocks(text: string) {
  const { text: words, styles } = styled(text.trim())
  const elements: object[] = []
  const add = (type: string, from: number, to: number) => {
    if (from < to) elements.push({ type, elements: inline(words, styles, from, to) })
  }
  let last = 0
  // Each is a block of its own: the line break after it is not said twice.
  for (const { is, at, length } of styles.toSorted((a, b) => a.at - b.at)) {
    if ((is !== 'quote' && is !== 'pre') || at < last) continue
    add('rich_text_section', last, at)
    add(is === 'pre' ? 'rich_text_preformatted' : 'rich_text_quote', at, at + length)
    last = at + length + (words[at + length] === '\n' ? 1 : 0)
  }
  add('rich_text_section', last, words.length)
  return elements.length ? [{ type: 'rich_text', elements }] : undefined
}
/** Said in a notification, and to a screen reader. */
const plain = (text: string) => cut(withoutMarkdown(text.trim()), 3000)

/** Sends a file to Slack, for nobody to see yet. */
async function upload(ctx: PlatformCtx, m: MediaFile) {
  const what = `Slack upload of ${m.name}`
  const to = await api(
    ctx,
    'files.getUploadURLExternal',
    { filename: fileName(m), length: m.file.size, alt_txt: m.alt ? cut(m.alt, 1000) : undefined },
    { what },
  )
  const res = await ctx.fetch(must(to.upload_url, what), { method: 'POST', body: m.file })
  if (!res.ok) await jsonOrThrow(res, what)
  return must<string>(to.file_id, what)
}

/**
 * A message's id here is its time in the channel, which is its id at Slack, and then those of its
 * files: "1503435956.000247/F1/F2". Slack tells the time only of a message without files.
 */
const idOf = (ts: string, files: string[] = []) => [ts, ...files].join('/')

/** The time of a message with files: asked for, as Slack puts it in the channel a moment later. */
async function timeOf(ctx: PlatformCtx, chat: string, [file]: string[], tries = 8) {
  for (let n = 0; n < tries; n++) {
    const fine = ['file_not_found', 'file_deleted']
    const { ok, file: f } = await api(ctx, 'files.info', { file }, { fine })
    if (!ok) return ''
    const at = (f?.shares?.public ?? f?.shares?.private)?.[chat]?.[0]?.ts
    if (at) return String(at)
    await pollWait(ctx, n)
  }
  return ''
}

/** The time of a message, asked for again where it was not known, and its files. */
async function read(ctx: PlatformCtx, chat: string, id: string): Promise<[string, ...string[]]> {
  const [ts, ...files] = id.split('/')
  return [ts || (await timeOf(ctx, chat, files)), ...files]
}

const chatOf = (ctx: PlatformCtx) => {
  const chat = tokenOf(ctx)?.chat
  if (!chat) throw new SetupError('Test the channel first, so it is found.')
  return chat
}

export const slack: Platform = {
  id: 'slack',
  name: 'Slack',
  short: 'S',
  // Slack takes some 12,000 with formatting, where links lead and all (slackapi/bolt-js 2509).
  limit: 10_000,
  about: 'Post to a Slack channel through your own app.',
  hint: 'Free, and no review needed. Make the app from a link with everything filled in, paste its token, and invite it to your channel.',
  fields: [
    {
      key: 'botToken',
      label: 'Bot User OAuth Token',
      placeholder: 'xoxb-...',
      secret: true,
      app: true,
    },
  ],
  permissions: [
    {
      id: 'chat:write',
      label: 'chat:write',
      why: 'Post in the channels you invite it to.',
      need: 'required',
    },
    {
      id: 'files:write',
      label: 'files:write, files:read',
      why: 'Send photos and videos, and know where they went.',
      need: 'required',
    },
    {
      id: 'channels:read',
      label: 'channels:read, groups:read',
      why: 'List the channels it is in.',
      need: 'required',
    },
    { id: 'pins:write', label: 'pins:write', why: 'Pin a post to its channel.', need: 'optional' },
    {
      id: 'channels:history',
      label: 'channels:history',
      why: `Not needed: ${BRAND.name} does not read what people write.`,
      need: 'no',
    },
  ],
  guide: () => [
    {
      title: 'Make the app',
      text: 'Open the link, pick your workspace and press Create: the name and the permissions are filled in. Some workspaces ask an admin first.',
      link: { href: NEW_APP, label: 'Make the app in Slack' },
      perms: true,
    },
    {
      title: 'Install it',
      text: 'In the settings of the app, open OAuth & Permissions and press Install. Then copy the Bot User OAuth Token and paste it here.',
    },
    {
      title: 'Invite it to your channel',
      text: 'In the Slack channel, public or private, send this as a message. Then Test. In more than one channel? Pick the one to post to, and add another account for each of the others.',
      copy: { label: 'Write in the channel', value: INVITE },
    },
  ],
  oauth: false,
  // In the thread under the post, as people answer there.
  threads: 'replies',
  firstComment: true,
  noCard: true,
  media: {
    maxImages: 10,
    mixed: true,
    maxImageBytes: 1_000_000_000,
    maxVideoBytes: 1_000_000_000,
    maxAlt: 1000,
  },
  addAnother: `write ${INVITE} in the other channel, then test again`,

  async test(ctx) {
    await api(ctx, 'auth.test')
    const found = await channels(ctx)
    const chat = tokenOf(ctx)?.chat ?? found[0]?.id
    if (!chat)
      throw new SetupError(
        `The app is in no channel yet. In the Slack channel, write ${INVITE}, then test again.`,
      )
    return use(ctx, chat, found)
  },

  choices(ctx) {
    const { chat, found = [] } = tokenOf(ctx) ?? {}
    return found.length > 1 || !found.some((c) => c.id === chat) ? found : []
  },

  async choose(ctx, id) {
    return use(ctx, id, await channels(ctx))
  },

  async publish(ctx, parts, progress) {
    const chat = chatOf(ctx)
    const ids = [...progress.done]
    let root = ids[0]?.split('/')[0]
    for (const [i, { text, media, noCard }] of parts.entries()) {
      if (ids[i]) continue
      if (i && !root) [root] = await read(ctx, chat, ids[0])
      if (i && !root)
        throw new ApiError('Slack did not say where the post is. Try again soon.', 503)
      const files: string[] = []
      for (const m of pickMedia(media, this.media)) files.push(await upload(ctx, m))
      progress.sending(i)
      const what = 'Slack post'
      if (files.length) {
        await api(
          ctx,
          'files.completeUploadExternal',
          {
            files: files.map((id) => ({ id })),
            channel_id: chat,
            thread_ts: root,
            blocks: blocks(text),
          },
          { what },
        )
        // It is out, whatever keeps Slack from telling the time.
        progress.created(i, idOf('', files))
        ids[i] = idOf(await timeOf(ctx, chat, files).catch(() => ''), files)
      } else {
        const sent = await api(
          ctx,
          'chat.postMessage',
          {
            channel: chat,
            thread_ts: root,
            blocks: blocks(text),
            text: plain(text),
            unfurl_links: !noCard,
            unfurl_media: !noCard,
          },
          { what },
        )
        ids[i] = idOf(must(sent.ts, what))
      }
      root ??= ids[i].split('/')[0]
      progress.created(i, ids[i])
    }
    const link =
      root &&
      (await api(ctx, 'chat.getPermalink', { channel: chat, message_ts: root }).catch(() => null))
    return { id: ids[0], url: link?.permalink }
  },

  async edit(ctx, { ids: [id], text }) {
    const chat = chatOf(ctx)
    const [ts, ...files] = await read(ctx, chat, id)
    const r = await api(
      ctx,
      'chat.update',
      {
        channel: chat,
        ts,
        blocks: blocks(text) ?? [],
        text: plain(text),
        file_ids: files.length ? files : undefined,
      },
      { what: 'Slack edit', fine: ['message_not_found'] },
    )
    if (!r.ok) throw new ApiError('The message is gone', 404)
  },

  async remove(ctx, { id }) {
    const chat = chatOf(ctx)
    const what = 'Slack delete'
    const [ts, ...files] = await read(ctx, chat, id)
    // One deleted in Slack already is done. A file stays in the workspace when only its message goes.
    for (const file of files)
      await api(ctx, 'files.delete', { file }, { what, fine: ['file_not_found', 'file_deleted'] })
    if (ts)
      await api(ctx, 'chat.delete', { channel: chat, ts }, { what, fine: ['message_not_found'] })
  },

  async pin(ctx, id) {
    const chat = chatOf(ctx)
    const [timestamp] = await read(ctx, chat, id)
    const args = { channel: chat, timestamp }
    const fine = ['already_pinned', 'message_not_found']
    const r = await api(ctx, 'pins.add', args, { what: 'Slack pin', fine })
    if (r.error === 'message_not_found') throw new ApiError('The message is gone', 404)
  },
}
