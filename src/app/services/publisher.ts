import type { Instance } from "../../core/instance";
import { PermanentError } from "../../core/jobs";
import { AuthExpiredError, platform, type MediaFile, type PublishPart } from "../platforms";
import * as channels from "./channels";
import { queuePaused } from "./settings";
import { auditPost } from "./audit";
import { get as getPost } from "./posts";

type Target = { channel_id: string; text_override: string | null; status: string };

function mediaFiles(inst: Instance, postId: string): MediaFile[] {
  return inst.db.query<{ id: string; name: string; kind: "image" | "video"; mime: string; size: number; alt: string; file_key: string }, [string]>(
    "SELECT m.id, m.name, m.kind, m.mime, m.size, COALESCE(pm.alt, m.alt) AS alt, m.file_key FROM post_media pm JOIN media m ON m.id = pm.media_id WHERE pm.post_id = ? ORDER BY pm.position")
    .all(postId).map((m) => ({ ...m, file: inst.files.file(m.file_key) }));
}

/** Job handler for "post.publish". Publishes to every target that is not done yet. */
export async function publishPost(inst: Instance, postId: string, attempt: number) {
  const post = inst.db.query<{ status: string; text: string; thread: string; first_comment: string | null; scheduled_at: number | null }, [string]>(
    "SELECT status, text, thread, first_comment, scheduled_at FROM posts WHERE id = ?").get(postId);
  if (!post || (post.status !== "scheduled" && post.status !== "publishing")) return;
  if (queuePaused(inst)) {
    inst.jobs.enqueue("post.publish", { postId }, { runAt: inst.now() + 60_000, dedupeKey: `post:${postId}:paused`, maxAttempts: 4 });
    return;
  }
  const t = inst.now();
  inst.db.query("UPDATE posts SET status = 'publishing', attempts = ?, last_try_at = ?, updated_at = ? WHERE id = ?").run(attempt, t, t, postId);

  const targets = inst.db.query<Target, [string]>("SELECT channel_id, text_override, status FROM post_targets WHERE post_id = ?").all(postId);
  const thread = JSON.parse(post.thread) as string[];
  const media = mediaFiles(inst, postId);
  const errors: string[] = [];
  let authFailed = false;

  for (const tg of targets) {
    if (tg.status === "published") continue;
    const p = platform(tg.channel_id);
    const main = tg.text_override ?? post.text;
    const parts: PublishPart[] = p.threads
      ? [{ text: main, media }, ...thread.filter((s) => s.trim()).map((text) => ({ text, media: [] }))]
      : [{ text: [main, ...thread].filter((s) => s.trim()).join("\n\n"), media }];
    try {
      const r = await p.publish(channels.ctxFor(inst, p.id), parts, p.firstComment ? post.first_comment ?? undefined : undefined);
      inst.db.query("UPDATE post_targets SET status = 'published', remote_id = ?, remote_url = ?, remote_parts = ?, error = NULL, published_at = ? WHERE post_id = ? AND channel_id = ?")
        .run(r.id, r.url ?? null, JSON.stringify(r.parts ?? [r.id]), inst.now(), postId, p.id);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (e instanceof AuthExpiredError) { authFailed = true; channels.markExpired(inst, p.id, msg); }
      inst.db.query("UPDATE post_targets SET status = 'failed', error = ? WHERE post_id = ? AND channel_id = ?").run(msg, postId, p.id);
      errors.push(`${p.name}: ${msg}`);
      inst.log.warn(`publish ${postId} to ${p.id} failed`, msg);
    }
  }

  if (!errors.length) {
    inst.db.query("UPDATE posts SET status = 'published', published_at = ?, fail_reason = NULL, updated_at = ? WHERE id = ?").run(inst.now(), inst.now(), postId);
    auditPost(inst, null, "post.published", getPost(inst, postId));
    inst.jobs.enqueue("metrics.sync", { postId }, { runAt: inst.now() + 30 * 60_000, dedupeKey: `metrics:${postId}` });
    return;
  }
  inst.db.query("UPDATE posts SET status = 'scheduled', fail_reason = ?, updated_at = ? WHERE id = ?").run(errors.join("\n"), inst.now(), postId);
  const msg = errors.join("\n");
  throw authFailed ? new PermanentError(msg) : new Error(msg);
}

/** Called when the job gives up: the post shows as failed with the reason. */
export function markFailed(inst: Instance, postId: string, reason: string) {
  const r = inst.db.query("UPDATE posts SET status = 'failed', fail_reason = ?, updated_at = ? WHERE id = ? AND status != 'published'").run(reason, inst.now(), postId);
  if (r.changes) auditPost(inst, null, "post.failed", getPost(inst, postId), reason.split("\n")[0].slice(0, 200));
}
