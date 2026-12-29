import { type Platform, type PlatformCtx, SetupError } from './types'

const nameOf = (ctx: PlatformCtx) => (ctx.keys.name ?? '').trim().replace(/\s+/g, ' ')

/** Any place without a way in for apps (TikTok, Pinterest): at the post's time you post it there yourself. */
export const reminder: Platform = {
  id: 'reminder',
  name: 'Reminder',
  short: '!',
  byHand: true,
  named: true,
  // YouTube's, the longest of the usual ones.
  limit: 5000,
  about: 'Any other place, like TikTok or Pinterest: you get a notification and post it yourself.',
  hint: 'Nothing to connect. At the time of a post your phone gets a notification, with the text and files ready to share.',
  fields: [{ key: 'name', label: 'Where you post', placeholder: 'TikTok', secret: false }],
  permissions: [],
  guide: () => [
    {
      title: 'Turn on notifications',
      text: 'On the phone you post from, open Settings › General and turn on notifications. A post waiting for you also shows at the top of the Calendar and the Queue.',
    },
    {
      title: 'When a post is due',
      text: 'Tap the notification. Share copies the text and opens your phone’s share sheet with the files: pick the app, then paste the text. Once it is out, press “I posted it”: until then you are told once more, an hour later.',
    },
  ],
  oauth: false,
  threads: false,
  // Shown with the text, to add by hand.
  firstComment: true,
  media: { maxImages: 20, mixed: true },

  async test(ctx) {
    const name = nameOf(ctx)
    if (!name || name.length > 40) throw new SetupError('Give it a name of 1 to 40 characters.')
    return { id: name.toLowerCase(), name }
  },
  // Its id is set once the person has posted it.
  publish: async () => ({ id: '' }),
  // A reminder cut off, or due before a restore, is given again.
  find: async () => null,
  noRemove: 'You posted it there yourself, so delete it there too.',
}
