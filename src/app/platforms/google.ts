import type { Rules } from './types'

/** Google lets only apps it has looked at post for a business: Wingpost goes through Buffer's or Zernio's. */
export const google: Rules = {
  id: 'google',
  name: 'Google Business',
  short: 'G',
  limit: 1500,
  // Of an answer to a review.
  commentLimit: 4000,
  threads: false,
  firstComment: false,
  button: true,
  event: true,
  media: {
    maxImages: 1,
    noVideo: 'takes no videos.',
    imageTypes: ['image/jpeg', 'image/png'],
    maxImageBytes: 5_000_000,
    minPhoto: [400, 300],
  },
}
