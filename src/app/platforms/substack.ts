import type { Rules } from './types'

/** Substack has no API for posts, so Wingpost sends its Notes through Buffer. */
export const substack: Rules = {
  id: 'substack',
  name: 'Substack Notes',
  short: 'Su',
  limit: 10_000,
  threads: false,
  firstComment: false,
  media: { maxImages: 6, maxImageBytes: 10_000_000 },
}
