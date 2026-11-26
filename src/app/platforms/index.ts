import { bluesky } from "./bluesky";
import { facebook } from "./facebook";
import type { Platform } from "./types";
import { x } from "./x";

/**
 * Supported platforms, in display order. To add one (Instagram, LinkedIn, Threads, Mastodon...),
 * write a module that implements `Platform` and add it here. Nothing else needs to change.
 */
export const PLATFORMS: Platform[] = [x, facebook, bluesky];

const byId = new Map(PLATFORMS.map((p) => [p.id, p]));

export function platform(id: string): Platform {
  const p = byId.get(id);
  if (!p) throw new Error(`Unknown platform: ${id}`);
  return p;
}

export function registerPlatform(p: Platform) {
  if (!byId.has(p.id)) PLATFORMS.push(p);
  byId.set(p.id, p);
}

export * from "./types";
