import { BRAND } from '../../brand'
import {
  type Account,
  ApiError,
  AuthExpiredError,
  named,
  pickMedia,
  type Platform,
  type PlatformCtx,
  SetupError,
} from './types'

const REFUSED = 'Zalo rejected the bot token. Paste the newest one Zalo sent you.'
const OUT =
  'The bot can’t write in this Zalo group. Add it there again, write a message there that names it, then Test.'

/** Calls the Bot API. It answers 200 for an error too, and says in `error_code` what is wrong. */
async function bot(
  ctx: PlatformCtx,
  method: string,
  body: Record<string, unknown> | FormData = {},
  what = 'Zalo',
): Promise<any> {
  const token = (ctx.keys.botToken ?? '').trim()
  if (!/^\d+:[\w-]+$/.test(token))
    throw new SetupError('Paste the bot token Zalo sent you, like 123456:abc-xyz')
  const res = await ctx.fetch(`https://bot-api.zaloplatforms.com/bot${token}/${method}`, {
    method: 'POST',
    ...(body instanceof FormData
      ? { body }
      : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  })
  const r: any = await res.json().catch(() => ({}))
  if (r.ok) return r.result
  // An answer cut short may be of a message that is out: nothing is sent again on a guess.
  if (res.ok && !r.error_code) throw new Error(`${what}: the answer from Zalo could not be read`)
  const code = Number(r.error_code ?? res.status)
  if (code === 401) throw new AuthExpiredError(REFUSED)
  if (code === 410 || code === 422) throw new AuthExpiredError(OUT)
  if (code === 423)
    throw new ApiError('Zalo refused the text: it has a word Zalo does not allow.', 400)
  // Of the month: trying again soon is of no use.
  if (code === 429)
    throw new SetupError(
      'The bot has sent all the messages Zalo lets it send in a month (3,000 on the free plan).',
    )
  // To Zalo, 403 is a fault of its own.
  throw new ApiError(
    `${what} failed (${code}): ${r.description ?? res.statusText}`,
    code === 403 ? 500 : code,
  )
}

type Group = { id: string; name: string }
/** The group this account posts to, and the others the bot heard from. */
type Token = { chat?: string; found: Group[] }
const tokenOf = (ctx: PlatformCtx) => ctx.token as Token | undefined

/**
 * The groups where someone has just named the bot: it can list none, and Zalo shows no id. It hears
 * one message at a time, and each only once.
 */
async function listen(ctx: PlatformCtx) {
  const groups = new Map<string, Group>()
  let alone = false
  // Some 20 seconds, for a message that is only being written now.
  for (let quiet = 0, n = 0; quiet < (groups.size ? 1 : 4) && n < 30; n++) {
    const heard = await bot(ctx, 'getUpdates', { timeout: '5' }).catch((e) => {
      if (e instanceof ApiError && e.status === 408) return null
      throw e
    })
    const news = [heard ?? []].flat()
    if (!news.length) quiet++
    for (const { message: m } of news) {
      const { id, chat_type: type } = m?.chat ?? {}
      if (type === 'GROUP')
        groups.set(id, { id, name: `The group where ${m.from?.display_name ?? 'someone'} wrote` })
      else alone = true
    }
  }
  return { groups: [...groups.values()], alone }
}

/** That the bot may write in the group: Zalo tells no more about one. */
async function check(ctx: PlatformCtx, { chat, found }: Token): Promise<Account> {
  await bot(ctx, 'sendChatAction', { chat_id: chat, action: 'typing' })
  return {
    id: chat!,
    name: (ctx.keys.name ?? '').trim() || found.find((x) => x.id === chat)?.name || 'Zalo group',
  }
}

/** Posts go to this group from now on, once it is known that they can. */
async function pick(ctx: PlatformCtx, token: Token) {
  const account = await check(ctx, token)
  ctx.saveToken(token)
  return account
}

export const zalo: Platform = {
  id: 'zalo',
  name: 'Zalo',
  short: 'Z',
  limit: 2000,
  about: 'Post to a Zalo group through your own bot.',
  hint: 'Free, and no review needed. Make a bot in Zalo, add it to your group, paste its token, and write a message in the group that names the bot. The group is then found.',
  fields: [
    {
      key: 'botToken',
      label: 'Bot token',
      placeholder: '123456:abc-xyz',
      secret: true,
      app: true,
    },
    {
      key: 'name',
      label: 'Name of the group (optional)',
      placeholder: 'Bakery friends',
      secret: false,
      loose: true,
      optional: true,
    },
  ],
  permissions: [],
  guide: () => [
    {
      title: 'Make a bot',
      text: 'In the Zalo app, search for the account Zalo Bot Manager and open it. Choose “Tạo bot” (Make a bot) in its menu. The name has to start with Bot, like Bot MyShop: your posts show it. Zalo then sends you the bot token in a message: copy it.',
      link: { href: 'https://bot.zaloplatforms.com/docs/create-bot/', label: 'Zalo’s own steps' },
      copy: { label: 'Search for', value: 'Zalo Bot Manager' },
    },
    {
      title: 'Add the bot to your group',
      text: 'In the group, choose Add members and pick your bot. A free bot can be in three groups, and send 3,000 messages a month: each photo is one.',
    },
    {
      title: 'Let the group be found',
      text: `Paste the bot token here. In the group, write a message that names the bot, like “@Bot MyShop hello”, then Test: ${BRAND.name} finds the group by it. For another group, add another account and do the same there.`,
    },
  ],
  oauth: false,
  threads: false,
  fileByFile: true,
  firstComment: false,
  // A video goes as a file, which plays in the chat.
  media: {
    maxImages: 10,
    mixed: true,
    imageTypes: ['image/jpeg', 'image/png', 'image/webp'],
    maxImageBytes: 10_000_000,
    videoTypes: ['video/mp4', 'video/quicktime'],
    maxVideoBytes: 50_000_000,
  },
  noRemove: 'Zalo lets no bot delete a message. An admin of the group can.',
  addAnother: 'write a message that names the bot in the other group, then test again',

  async test(ctx) {
    const me = await bot(ctx, 'getMe')
    const { chat, found = [] } = tokenOf(ctx) ?? {}
    // Out of the group it had: another one may have been made, or another bot.
    let out: AuthExpiredError | undefined
    if (chat)
      try {
        return await check(ctx, { chat, found })
      } catch (e) {
        if (!(e instanceof AuthExpiredError) || e.message !== OUT) throw e
        out = e
      }
    const { groups, alone } = await listen(ctx)
    if (!groups.length)
      throw (
        out ??
        new SetupError(
          me.can_join_groups === false && !alone
            ? 'Zalo says this bot may not join groups. Look in its settings in Zalo Bot Creator, add it to your group, write a message there that names the bot, then test again.'
            : alone
              ? 'You wrote to the bot itself. Write a message in the group that names the bot, like “@Bot MyShop hello”, then test again.'
              : `The bot has heard from no group yet. Write a message in the group that names the bot, like “@Bot MyShop hello”, then test again. If another app uses this bot too, that one gets the messages: give ${BRAND.name} a bot of its own.`,
        )
      )
    const before = found.filter((x) => x.id !== chat && !groups.some((g) => g.id === x.id))
    return pick(ctx, { chat: groups[0].id, found: [...groups, ...before] })
  },

  choices(ctx) {
    const found = tokenOf(ctx)?.found ?? []
    return found.length > 1 ? found : []
  },

  async choose(ctx, id) {
    return pick(ctx, { chat: id, found: tokenOf(ctx)?.found ?? [] })
  },

  async publish(ctx, [{ text, media }], progress) {
    const chat = tokenOf(ctx)?.chat
    if (!chat) throw new SetupError('Test the channel first, so the group is found.')
    const ids = [...progress.done]
    const files = pickMedia(media, this.media)
    // The text goes with the first file.
    for (const [i, m] of (files.length ? files : [null]).entries()) {
      if (ids[i]) continue
      const words = i ? '' : text
      progress.sending(i)
      let sent
      if (m) {
        const fd = new FormData()
        fd.set('chat_id', chat)
        if (words) fd.set('caption', words)
        fd.set(m.kind === 'video' ? 'file' : 'photo', named(m))
        sent = await bot(ctx, m.kind === 'video' ? 'sendFile' : 'sendPhoto', fd, 'Zalo post')
      } else sent = await bot(ctx, 'sendMessage', { chat_id: chat, text: words }, 'Zalo post')
      ids[i] = String(sent.message_id)
      progress.created(i, ids[i])
    }
    return { id: ids[0] }
  },
}
