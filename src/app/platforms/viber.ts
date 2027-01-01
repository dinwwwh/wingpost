import {
  ApiError,
  AuthExpiredError,
  jsonOrThrow,
  type MediaFile,
  must,
  pickMedia,
  type Platform,
  type PlatformCtx,
  sentNothing,
  SetupError,
} from './types'

const NO_WEBHOOK = 10

/** Calls the API of the channel. It answers 200 for an error too, and says in `status` what is wrong. */
async function api(ctx: PlatformCtx, path: string, what: string, body: object = {}) {
  const res = await ctx.fetch(`https://chatapi.viber.com/pa/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ auth_token: ctx.keys.token.trim(), ...body }),
  })
  const r = await jsonOrThrow(res, what)
  // May be of a message that is out: nothing is sent again on a guess.
  if (typeof r?.status !== 'number') throw new Error(`${what}: the answer could not be read`)
  switch (r.status) {
    case 0:
      return r
    case 2:
    case 8:
      throw new AuthExpiredError(
        'Viber does not know this token. Copy it again from Developer Tools in your channel.',
      )
    case 7:
    case 9:
      throw new SetupError('Viber has blocked this channel. Ask Viber’s support why.')
    case 12:
      throw new ApiError(`${what} failed: Viber asks to slow down.`, 429)
    default:
      throw Object.assign(
        new ApiError(`${what} failed (${r.status}): ${r.status_message ?? 'no reason given'}`, 400),
        { code: r.status },
      )
  }
}

/** Viber wants an address it can tell things to before it takes a post, though it tells nothing. */
async function giveAddress(ctx: PlatformCtx) {
  if (!ctx.address)
    throw new SetupError(
      'Viber takes posts only from a server with a public address that starts with https. Set the public URL in Settings, General.',
    )
  await api(ctx, 'set_webhook', 'Viber setup', { url: ctx.address }).catch((e) => {
    throw e.code === 1
      ? new SetupError(
          `Viber could not open ${ctx.address}. Look whether it opens on a phone that is not in your Wi-Fi.`,
        )
      : e
  })
}

/** Pictures and videos are shown from here, as Viber does not say that it keeps a copy. */
async function fileOf(m: MediaFile) {
  if (m.kind === 'image') return { type: 'picture', text: '', media: await m.publicUrl(1280, true) }
  return {
    type: 'video',
    media: await m.publicUrl(undefined, true),
    size: m.size,
    duration: m.seconds ? Math.ceil(m.seconds) : undefined,
    thumbnail: (await m.still(400)) ? await m.publicUrl(400, true) : undefined,
  }
}

export const viber: Platform = {
  id: 'viber',
  name: 'Viber',
  short: 'V',
  limit: 7000,
  about: 'Post to your Viber channel.',
  hint: 'Copy the token of your channel from Viber on your phone and paste it here. Free, and no review needed.',
  fields: [
    {
      key: 'token',
      label: 'Channel token',
      placeholder: '445da6az1s345z78-dazcczb2…',
      secret: true,
    },
  ],
  permissions: [],
  guest: {
    they: 'In Viber on your phone, open your channel, then its info screen, and scroll down to Developer Tools. Copy the token there. Only the superadmin of the channel sees it. With it, posts go to your channel.',
  },
  guide: () => [
    {
      title: 'Copy the token of your channel',
      text: 'In Viber on your phone, open your channel and tap its name for the info screen. Scroll down to Developer Tools and copy the token. Only the superadmin of a channel sees it.',
      link: {
        href: 'https://developers.viber.com/docs/tools/channels-post-api/',
        label: 'Viber’s own steps',
      },
    },
    {
      title: 'Paste it here',
      text: 'Viber takes posts only from a server with a public https address (Settings, General). It asks that address once whether it is there.',
    },
  ],
  oauth: false,
  threads: false,
  fileByFile: true,
  firstComment: false,
  media: {
    maxImages: 10,
    mixed: true,
    imageTypes: ['image/jpeg'],
    jpeg: true,
    videoTypes: ['video/mp4'],
    maxVideoBytes: 50_000_000,
    maxVideoSeconds: 180,
    noHevc: true,
    caption: 768,
    byUrl: 'lasting',
  },
  noRemove: 'Viber lets no app delete a message. You can, in the channel.',

  async test(ctx) {
    const me = await api(ctx, 'get_account_info', 'Viber channel check')
    // One that is there may be of another program.
    if (!me.webhook) await giveAddress(ctx)
    return {
      id: must(me.id ?? me.Id, 'Viber channel check'),
      name: me.chat_hostname || me.name || 'Viber channel',
      picture: me.icon,
    }
  },

  async publish(ctx, [{ text, media }], progress) {
    const ids = [...progress.done]
    const files = pickMedia(media, this.media)
    const messages: object[] = await Promise.all(files.map(fileOf))
    // Under the first photo where it fits, else on its own after them.
    if (files[0]?.kind === 'image' && text.length <= 768) Object.assign(messages[0], { text })
    else if (text.trim()) messages.push({ type: 'text', text })
    // It wants to know which superadmin posts. People see the channel.
    const { members = [] } = await api(ctx, 'get_account_info', 'Viber post').catch((e) => {
      throw sentNothing(e)
    })
    const from = members.find((x: any) => x.role === 'superadmin')?.id
    if (!from) throw new SetupError('Viber names no superadmin of this channel, who it posts as.')
    for (const [i, message] of messages.entries()) {
      if (ids[i]) continue
      progress.sending(i)
      const send = () => api(ctx, 'post', 'Viber post', { from, ...message })
      const sent = await send().catch(async (e) => {
        if (e.code !== NO_WEBHOOK) throw e
        await giveAddress(ctx)
        return send()
      })
      ids[i] = String(must(sent.message_token, 'Viber post'))
      progress.created(i, ids[i])
    }
    return { id: ids[0] }
  },
}
