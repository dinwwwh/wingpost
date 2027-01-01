import { UserError } from '../../core/errors'
import { blogger } from './blogger'
import { bluesky } from './bluesky'
import { BUFFER_PLATFORMS } from './buffer'
import { buttondown } from './buttondown'
import { devto } from './devto'
import { discord } from './discord'
import { facebook } from './facebook'
import { ghost } from './ghost'
import { instagram } from './instagram'
import { instagramFb } from './instagram-fb'
import { line } from './line'
import { linkedin } from './linkedin'
import { listmonk } from './listmonk'
import { mastodon } from './mastodon'
import { matrix } from './matrix'
import { micropub } from './micropub'
import { misskey } from './misskey'
import { nostr } from './nostr'
import { peertube } from './peertube'
import { pixelfed } from './pixelfed'
import { reminder } from './reminder'
import { slack } from './slack'
import { telegram } from './telegram'
import { threads } from './threads'
import { tumblr } from './tumblr'
import type { Platform } from './types'
import { viber } from './viber'
import { webhook } from './webhook'
import { wordpress } from './wordpress'
import { wordpressCom } from './wordpress-com'
import { x } from './x'
import { youtube } from './youtube'
import { zalo } from './zalo'
import { ZERNIO_PLATFORMS } from './zernio'

/**
 * Supported platforms, in display order. To add one,
 * write a module that implements `Platform` and add it here. Nothing else needs to change.
 */
export const PLATFORMS: Platform[] = [
  x,
  facebook,
  instagramFb,
  instagram,
  threads,
  linkedin,
  youtube,
  bluesky,
  mastodon,
  misskey,
  pixelfed,
  tumblr,
  peertube,
  telegram,
  discord,
  slack,
  matrix,
  line,
  zalo,
  viber,
  wordpress,
  wordpressCom,
  ghost,
  blogger,
  micropub,
  devto,
  nostr,
  listmonk,
  buttondown,
  webhook,
  reminder,
  ...BUFFER_PLATFORMS,
  ...ZERNIO_PLATFORMS,
]

const byId = new Map(PLATFORMS.map((p) => [p.id, p]))

export function platform(id: string): Platform {
  const p = byId.get(id)
  if (!p) throw new UserError(`Unknown channel: ${id}`, 'NOT_FOUND')
  return p
}

/** The platform as it takes this post: its articles have rules of their own. */
export function platformFor(id: string, post: { asArticle?: boolean }): Platform {
  const p = platform(id)
  return (post.asArticle && p.asArticle) || p
}

export * from './types'
