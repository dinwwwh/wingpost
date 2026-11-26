import { and, asc, eq, ne, sql } from "drizzle-orm";
import type { Instance } from "../../core/instance";
import { PermanentError } from "../../core/jobs";
import { AuthExpiredError, isRetryable, platform, type MediaFile, type PublishPart } from "../platforms";
import * as channels from "./channels";
import { queuePaused } from "./settings";
import { auditPost } from "./audit";
import { media, postMedia, posts, postTargets } from "../schema";
import { get as getPost } from "./posts";

function mediaFiles(inst: Instance, postId: string): MediaFile[] {
  return inst.db.select({ id: media.id, name: media.name, kind: media.kind, mime: media.mime, size: media.size, alt: sql<string>`COALESCE(${postMedia.alt}, ${media.alt})`, fileKey: media.fileKey })
    .from(postMedia).innerJoin(media, eq(media.id, postMedia.mediaId)).where(eq(postMedia.postId, postId)).orderBy(asc(postMedia.position)).all()
    .map(({ fileKey, ...m }) => ({ ...m, file: inst.files.file(fileKey) }));
}

// Posts being published right now, so two jobs for one post (say a resumed "paused" check
// and a retry) can never send it twice. Jobs run side by side since the queue went concurrent.
const busy = new WeakMap<Instance, Set<string>>();

/** Job handler for "post.publish". Publishes to every target that is not done yet. */
export async function publishPost(inst: Instance, postId: string, attempt: number) {
  const mine = busy.get(inst) ?? busy.set(inst, new Set()).get(inst)!;
  if (mine.has(postId)) return;
  mine.add(postId);
  try { await publishOnce(inst, postId, attempt); } finally { mine.delete(postId); }
}

async function publishOnce(inst: Instance, postId: string, attempt: number) {
  const post = inst.db.select().from(posts).where(eq(posts.id, postId)).get();
  if (!post || (post.status !== "scheduled" && post.status !== "publishing")) return;
  // Moved to a later time since this job was queued: the job for the new time will run it.
  if (post.status === "scheduled" && post.scheduledAt != null && post.scheduledAt > inst.now() + 5_000) return;
  if (queuePaused(inst)) {
    // Look again later (a minute by default); resuming the queue runs it at once.
    inst.jobs.enqueue("post.publish", { postId }, { runAt: inst.now() + inst.jobs.retryBaseMs * 2, dedupeKey: `post:${postId}:paused`, maxAttempts: 4 });
    return;
  }
  const t = inst.now();
  inst.db.update(posts).set({ status: "publishing", attempts: attempt, lastTryAt: t, updatedAt: t }).where(eq(posts.id, postId)).run();

  const targets = inst.db.select().from(postTargets).where(eq(postTargets.postId, postId)).all();
  const thread = JSON.parse(post.thread) as string[];
  const files = mediaFiles(inst, postId);
  const errors: string[] = [];
  let authFailed = false;
  let retryable = false;
  let retryAfterMs = 0;

  for (const tg of targets) {
    if (tg.status === "published") continue;
    const p = platform(tg.channelId);
    const main = tg.textOverride ?? post.text;
    const parts: PublishPart[] = p.threads
      ? [{ text: main, media: files }, ...thread.filter((s) => s.trim()).map((text) => ({ text, media: [] }))]
      : [{ text: [main, ...thread].filter((s) => s.trim()).join("\n\n"), media: files }];
    try {
      const r = await p.publish(channels.ctxFor(inst, p.id), parts, p.firstComment ? post.firstComment ?? undefined : undefined);
      inst.db.update(postTargets).set({ status: "published", remoteId: r.id, remoteUrl: r.url ?? null, remoteParts: JSON.stringify(r.parts ?? [r.id]), error: null, publishedAt: inst.now() })
        .where(and(eq(postTargets.postId, postId), eq(postTargets.channelId, p.id))).run();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (e instanceof AuthExpiredError) { authFailed = true; channels.markExpired(inst, p.id, msg); }
      inst.db.update(postTargets).set({ status: "failed", error: msg }).where(and(eq(postTargets.postId, postId), eq(postTargets.channelId, p.id))).run();
      errors.push(`${p.name}: ${msg}`);
      if (isRetryable(e)) { retryable = true; retryAfterMs = Math.max(retryAfterMs, Number((e as any)?.retryAfterMs) || 0); }
      inst.log.warn(`publish ${postId} to ${p.id} failed`, msg);
    }
  }

  if (!errors.length) {
    inst.db.update(posts).set({ status: "published", publishedAt: inst.now(), failReason: null, updatedAt: inst.now() }).where(eq(posts.id, postId)).run();
    auditPost(inst, null, "post.published", getPost(inst, postId));
    inst.jobs.enqueue("metrics.sync", { postId }, { runAt: inst.now() + 30 * 60_000, dedupeKey: `metrics:${postId}` });
    return;
  }
  inst.db.update(posts).set({ status: "scheduled", failReason: errors.join("\n"), updatedAt: inst.now() }).where(eq(posts.id, postId)).run();
  const msg = errors.join("\n");
  // Retrying only helps when some target failed for a reason that can pass.
  const err = authFailed || !retryable ? new PermanentError(msg) : new Error(msg);
  if (retryAfterMs) (err as any).retryAfterMs = retryAfterMs;
  throw err;
}

/** Called when the job gives up: the post shows as failed with the reason. */
export function markFailed(inst: Instance, postId: string, reason: string) {
  const r = inst.db.update(posts).set({ status: "failed", failReason: reason, updatedAt: inst.now() })
    .where(and(eq(posts.id, postId), ne(posts.status, "published"))).returning({ id: posts.id }).get();
  if (r) auditPost(inst, null, "post.failed", getPost(inst, postId), reason.split("\n")[0].slice(0, 200));
}
