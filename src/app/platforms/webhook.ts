import {
  ApiError,
  fileName,
  jsonOrThrow,
  pickMedia,
  type Platform,
  type PlatformCtx,
  SetupError,
} from './types'

const nameOf = (ctx: PlatformCtx) => (ctx.keys.name ?? '').trim().replace(/\s+/g, ' ')

function address(ctx: PlatformCtx): URL {
  const u = URL.parse((ctx.keys.url ?? '').trim())
  if (!u || !/^https?:$/.test(u.protocol))
    throw new SetupError('Paste the whole address of the webhook. It starts with https://')
  return u
}

/** Any other place, through a flow of the person's own (n8n, Zapier, Make): it gets the post as JSON. */
export const webhook: Platform = {
  id: 'webhook',
  name: 'Webhook',
  short: 'W',
  named: true,
  limit: 10_000,
  about: 'Any other place, through a flow of your own in n8n, Zapier or Make.',
  hint: 'At the time of a post its text and links to its files go to the address you give. Your flow does the rest.',
  fields: [
    { key: 'name', label: 'Where it posts', placeholder: 'WordPress', secret: false },
    {
      key: 'url',
      label: 'Webhook URL',
      placeholder: 'https://n8n.example.com/webhook/...',
      secret: true,
    },
  ],
  permissions: [],
  guide: ({ baseUrl }) => [
    {
      title: 'Start a flow with a webhook',
      text: 'In n8n, add a Webhook node, set its method to POST, copy its production URL and turn the flow on. In Zapier, pick Webhooks, then Catch Hook. In Make, pick Webhooks, then Custom webhook.',
    },
    {
      title: 'Use what it gets',
      text: `While your flow posts nowhere yet, publish a post with a photo to this channel: the flow then knows the fields to pick from. Add where it posts, and turn it on. Each post comes as JSON like this. A first comment comes as "comment". The links to the files work for some hours, from anywhere that can open ${baseUrl}.`,
      copy: {
        label: 'Example',
        value: JSON.stringify({
          id: '78764c7fd214a1b2c3d4',
          text: 'Fresh bread at 8',
          files: [{ url: `${baseUrl}media/...`, name: 'bread.jpg', type: 'image/jpeg', alt: '' }],
        }),
      },
    },
    {
      title: 'Answer, if you like',
      text: 'Answer with {"url": "https://..."} and View post opens that page. An error (400 or higher) shows on the post, and it can be sent again: the id stays the same, so your flow can tell.',
    },
  ],
  oauth: false,
  threads: false,
  firstComment: true,
  commentsWithPost: true,
  media: { maxImages: 20, mixed: true },
  noRemove: 'Your own flow posted it, so delete it there.',

  // Nothing is sent to the webhook itself: that would start the flow.
  async test(ctx) {
    const name = nameOf(ctx)
    if (!name || name.length > 40) throw new SetupError('Give it a name of 1 to 40 characters.')
    await ctx.fetch(new URL('/', address(ctx)), { method: 'HEAD', redirect: 'manual' })
    return { id: name.toLowerCase(), name }
  },

  async publish(ctx, [post, comment], progress) {
    const to = address(ctx)
    // The same on every try, and short enough for a flow to keep.
    const id = new Bun.CryptoHasher('sha256').update(progress.key(0)).digest('hex').slice(0, 20)
    if (progress.done[0]) return { id: progress.done[0] }
    const files = []
    for (const m of pickMedia(post.media, this.media))
      files.push({ url: await m.publicUrl(), name: fileName(m), type: m.mime, alt: m.alt })
    progress.sending(0)
    const res = await ctx.fetch(to, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id, text: post.text, comment: comment?.text, files }),
    })
    if (res.status >= 300 && res.status < 400)
      throw new SetupError('This address leads to another one. Paste the one it ends at.')
    if (!res.ok)
      await jsonOrThrow(res, 'Webhook').catch((e) => {
        // n8n and Zapier answer 404 for a flow that is off, Make 410.
        if (!(e instanceof ApiError) || (e.status !== 404 && e.status !== 410)) throw e
        throw new SetupError(`The flow is off, or its address has changed. ${e.message}`)
      })
    // Many answer with a word, or nothing. n8n may answer with a list.
    const answer = await res.text().catch(() => '')
    if (/^\s*<(!doctype )?html/i.test(answer))
      throw new SetupError('A web page answered. Copy the address of the webhook itself.')
    let url: unknown
    try {
      url = [JSON.parse(answer)].flat()[0]?.url
    } catch {}
    progress.created(0, id)
    if (comment) progress.created(1, id)
    return { id, url: typeof url === 'string' && /^https?:\/\//.test(url) ? url : undefined }
  },
}
