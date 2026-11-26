import type { Instance } from "../../core/instance";
import { AuthExpiredError } from "../platforms";
import { markExpired } from "./channels";

// Background reads (inbox, metrics) must not eat the API budget a creator needs for posting.
// When a platform says "out of credits" (402) or "too many requests" (429), they rest a while.
// A login that no longer works marks the channel "needs reconnecting", so the user sees it and
// background syncs stop calling with it until they reconnect.

const key = (ch: string) => `rest:${ch}`;

export const resting = (inst: Instance, ch: string) => inst.settings.get(key(ch), 0) > inst.now();

export function rest(inst: Instance, ch: string, e: unknown) {
  if (e instanceof AuthExpiredError) return markExpired(inst, ch, e.message);
  const status = (e as any)?.status;
  if (status !== 402 && status !== 429) return;
  const ms = Math.max(Number((e as any)?.retryAfterMs) || 0, status === 402 ? 6 * 3600_000 : 15 * 60_000);
  inst.settings.set(key(ch), inst.now() + ms);
  inst.log.info(`${ch}: background syncs rest for ${Math.round(ms / 60_000)} min (${status})`);
}
