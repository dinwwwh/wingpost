import type { Rules } from './types'

/** TikTok lets only apps it has looked at post for everyone to see: Wingpost goes through Buffer's or Zernio's. */
export const tiktok: Rules = {
  id: 'tiktok',
  name: 'TikTok',
  short: 'Tt',
  limit: 2200,
  photoText: 4000,
  threads: false,
  // A new post takes comments only once TikTok has named it, minutes later.
  firstComment: false,
  covers: true,
  ai: 'videos',
  paid: true,
  finish: true,
  bioLink: true,
  replyFrom: ['nobody'],
  media: {
    needed: true,
    maxImages: 35,
    imageTypes: ['image/jpeg', 'image/png', 'image/webp'],
    maxImageBytes: 20_000_000,
    maxVideoBytes: 4_000_000_000,
    minVideoSeconds: 3,
    maxVideoSeconds: 600,
  },
}
