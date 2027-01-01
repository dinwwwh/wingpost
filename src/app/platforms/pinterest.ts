import type { Rules } from './types'

/** Pinterest looks at each app before others see what it posts: Wingpost goes through Buffer's or Zernio's. */
export const pinterest: Rules = {
  id: 'pinterest',
  name: 'Pinterest',
  short: 'Pi',
  // Of the description. The title has 100 more.
  limit: 800,
  threads: false,
  firstComment: false,
  covers: true,
  ai: 'all',
  media: {
    needed: true,
    maxImages: 1,
    imageTypes: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'],
    videoTypes: ['video/mp4', 'video/quicktime'],
    maxImageBytes: 32_000_000,
    maxVideoBytes: 2_000_000_000,
    minVideoSeconds: 4,
    maxVideoSeconds: 900,
  },
}
