import { cut } from './count'
import { api, mastodon, plain, server, tokenOf } from './mastodon'
import type { Media, OnProfile, Platform } from './types'

const media: Media = {
  // The defaults; test() reads the server's own.
  maxImages: 4,
  maxImageBytes: 15_000_000,
  maxVideoBytes: 15_000_000,
  needed: true,
  mixed: true,
  imageTypes: ['image/jpeg', 'image/png'],
  videoTypes: ['video/mp4'],
  maxAlt: 1000,
}

/** Pixelfed takes what follows a "<" for a tag, and drops it: "I <3 this" would end at "I". */
const written = (text: string) => text.replace(/<(?=\S)/g, '< ')
const words = (text: string) => text.replace(/\s+/g, ' ').trim()

/** Pixelfed speaks Mastodon's language: only what it does in its own way is here. */
export const pixelfed: Platform = {
  ...mastodon,
  id: 'pixelfed',
  name: 'Pixelfed',
  short: 'P',
  about: 'Post photos and videos to your Pixelfed account on any server.',
  fields: [{ key: 'server', label: 'Server', placeholder: 'pixelfed.social', secret: false }],
  // It knows no narrower ones.
  permissions: [
    {
      id: 'write',
      label: 'write',
      why: 'Publish and delete posts, answer comments and like them.',
      need: 'required',
    },
    {
      id: 'read',
      label: 'read',
      why: 'Show which account it posts as, comments for the inbox, and likes for analytics.',
      need: 'required',
    },
  ],
  threads: false,
  media,
  poll: undefined,
  votes: undefined,
  covers: undefined,
  people: undefined,

  async test(ctx) {
    const me = await mastodon.test(ctx)
    // It names the size it makes photos smaller to, not the largest it takes.
    return { ...me, media: { ...me.media, maxPixels: undefined, maxVideoPixels: undefined } }
  },
  signInEnds(ctx) {
    const ends = tokenOf(ctx)?.ends
    return ends ? new Date(ends) : undefined
  },

  async publish(ctx, parts, progress) {
    const { id } = await mastodon.publish.call(
      this,
      ctx,
      parts.map((p) => ({
        ...p,
        text: written(p.text),
        // The most it takes.
        warning: p.warning && cut(p.warning, 140),
      })),
      progress,
    )
    return { id, url: `${server(ctx).origin}/p/${tokenOf(ctx)?.acct}/${id}` }
  },
  /** It does not tell a post's words as typed: they are compared as shown. */
  async find(ctx, { text, since, done }) {
    const list: any[] = await api(ctx, `/api/v1/accounts/${tokenOf(ctx)?.id}/statuses?limit=40`, {
      what: 'posts',
    })
    const found = list.find(
      (s) =>
        new Date(s.created_at) >= since &&
        !done.includes(s.id) &&
        !s.reblog &&
        words(plain(s.content ?? '')) === words(written(text)),
    )
    return found?.id ?? null
  },
  edit: (ctx, post) => mastodon.edit!(ctx, { ...post, text: written(post.text) }),
  reply(ctx, ref, text, photo) {
    return mastodon.reply!.call(this, ctx, ref, written(text), photo)
  },

  async profile(ctx) {
    const list: any[] = await api(
      ctx,
      `/api/v1/accounts/${tokenOf(ctx)?.id}/statuses?only_media=true&exclude_replies=true&limit=40`,
      { what: 'posts' },
    )
    return list
      .filter((s) => !s.reblog && s.media_attachments?.length)
      .map(({ id, created_at, url, media_attachments: [file, ...more] }): OnProfile => ({
        id,
        at: new Date(created_at),
        url,
        video: file.type === 'video',
        several: more.length > 0,
        picture: file.preview_url,
      }))
  },
}
