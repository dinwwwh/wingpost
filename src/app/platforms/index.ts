import { UserError } from '../../core/errors'
import { bluesky } from './bluesky'
import { facebook } from './facebook'
import { linkedin } from './linkedin'
import { mastodon } from './mastodon'
import { telegram } from './telegram'
import { threads } from './threads'
import type { Platform } from './types'
import { x } from './x'

/**
 * Supported platforms, in display order. To add one (Instagram, LinkedIn, Threads...),
 * write a module that implements `Platform` and add it here. Nothing else needs to change.
 */
export const PLATFORMS: Platform[] = [x, facebook, threads, linkedin, bluesky, mastodon, telegram]

const byId = new Map(PLATFORMS.map((p) => [p.id, p]))

export function platform(id: string): Platform {
  const p = byId.get(id)
  if (!p) throw new UserError(`Unknown channel: ${id}`, 'NOT_FOUND')
  return p
}

export * from './types'
