import { newId } from "../../core/auth/tokens";
import type { Instance } from "../../core/instance";
import { platform } from "../platforms";
import { addDays, fromZoned, zoned } from "../time";
import * as channels from "./channels";
import { UserError } from "./context";
import { general, tz } from "./settings";

export type PostStatus = "draft" | "scheduled" | "publishing" | "published" | "failed";

type PostRow = {
  id: string; status: PostStatus; text: string; thread: string; first_comment: string | null; scheduled_at: number | null;
  published_at: number | null; fail_reason: string | null; attempts: number; last_try_at: number | null; created_by: string | null;
  created_at: number; updated_at: number;
};
type TargetRow = { post_id: string; channel_id: string; text_override: string | null; status: string; remote_id: string | null; remote_url: string | null; remote_parts: string | null; error: string | null; published_at: number | null };

export type PostDTO = ReturnType<typeof toDTO>;

function toDTO(p: PostRow, targets: TargetRow[], media: { id: string; name: string; kind: string; alt: string }[]) {
  return {
    id: p.id, status: p.status, text: p.text, thread: JSON.parse(p.thread) as string[], firstComment: p.first_comment,
    scheduledAt: p.scheduled_at, publishedAt: p.published_at, failReason: p.fail_reason, attempts: p.attempts, lastTryAt: p.last_try_at,
    createdAt: p.created_at, updatedAt: p.updated_at,
    channels: targets.map((t) => t.channel_id),
    targets: targets.map((t) => ({ channelId: t.channel_id, textOverride: t.text_override, status: t.status, remoteId: t.remote_id, remoteUrl: t.remote_url, error: t.error, publishedAt: t.published_at })),
    media,
  };
}

function load(inst: Instance, rows: PostRow[]): PostDTO[] {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const q = ids.map(() => "?").join(",");
  const targets = inst.db.query<TargetRow, string[]>(`SELECT * FROM post_targets WHERE post_id IN (${q})`).all(...ids);
  const media = inst.db.query<{ post_id: string; id: string; name: string; kind: string; alt: string }, string[]>(
    `SELECT pm.post_id, m.id, m.name, m.kind, COALESCE(pm.alt, m.alt) AS alt FROM post_media pm JOIN media m ON m.id = pm.media_id WHERE pm.post_id IN (${q}) ORDER BY pm.position`).all(...ids);
  return rows.map((r) => toDTO(r, targets.filter((t) => t.post_id === r.id), media.filter((m) => m.post_id === r.id).map(({ post_id, ...m }) => m)));
}

export function get(inst: Instance, id: string): PostDTO {
  const r = inst.db.query<PostRow, [string]>("SELECT * FROM posts WHERE id = ?").get(id);
  if (!r) throw new UserError("Post not found", "NOT_FOUND");
  return load(inst, [r])[0];
}

export function list(inst: Instance, opts: { from?: number; to?: number; status?: PostStatus[]; limit?: number } = {}): PostDTO[] {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (opts.from !== undefined) { where.push("COALESCE(published_at, scheduled_at, updated_at) >= ?"); args.push(opts.from); }
  if (opts.to !== undefined) { where.push("COALESCE(published_at, scheduled_at, updated_at) < ?"); args.push(opts.to); }
  if (opts.status?.length) { where.push(`status IN (${opts.status.map(() => "?").join(",")})`); args.push(...opts.status); }
  const rows = inst.db.query<PostRow, (string | number)[]>(
    `SELECT * FROM posts ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY COALESCE(published_at, scheduled_at, updated_at) LIMIT ${Math.min(opts.limit ?? 1000, 5000)}`).all(...args);
  return load(inst, rows);
}

export function counts(inst: Instance) {
  const rows = inst.db.query<{ status: PostStatus; n: number }, []>("SELECT status, COUNT(*) AS n FROM posts GROUP BY status").all();
  const c: Record<PostStatus, number> = { draft: 0, scheduled: 0, publishing: 0, published: 0, failed: 0 };
  for (const r of rows) c[r.status] = r.n;
  return c;
}

export type SaveInput = {
  id?: string;
  channels: string[];
  text: string;
  overrides?: Record<string, string | null>;
  thread?: string[];
  firstComment?: string | null;
  media?: { id: string; alt?: string | null }[];
  action: "draft" | "schedule" | "now" | "queue";
  scheduledAt?: number | null;
};

function textFor(text: string, override: string | null | undefined) { return override ?? text; }

/** Checks a post can go out on its channels; returns human-readable problems. */
export function problems(inst: Instance, input: SaveInput): string[] {
  const out: string[] = [];
  if (!input.channels.length) out.push("Pick at least one channel.");
  for (const id of input.channels) {
    const p = platform(id);
    const ch = channels.describe(inst, id);
    if (!ch.enabled) out.push(`${p.name} is turned off.`);
    const t = textFor(input.text, input.overrides?.[id]);
    if (!t.trim() && !(input.media?.length)) out.push(`The ${p.name} version is empty.`);
    if (p.count(t) > p.limit) out.push(`The ${p.name} version is ${p.count(t) - p.limit} characters too long.`);
    if (p.threads) for (const [i, part] of (input.thread ?? []).entries()) if (p.count(part) > p.limit) out.push(`Thread post ${i + 2} is too long for ${p.name}.`);
    const media = mediaRows(inst, input.media ?? []);
    const vids = media.filter((m) => m.kind === "video").length;
    if (vids && !p.media.video) out.push(`${p.name} does not take video from ${"Wingpost"} yet.`);
    if (media.length - vids > p.media.maxImages) out.push(`${p.name} takes at most ${p.media.maxImages} images.`);
    if (p.media.maxImageBytes) for (const m of media) if (m.kind === "image" && m.size > p.media.maxImageBytes) out.push(`${m.name} is larger than ${Math.round(p.media.maxImageBytes / 1000)} KB, the ${p.name} limit.`);
  }
  return out;
}

function mediaRows(inst: Instance, refs: { id: string }[]) {
  if (!refs.length) return [];
  return inst.db.query<{ id: string; kind: string; size: number; name: string }, string[]>(`SELECT id, kind, size, name FROM media WHERE id IN (${refs.map(() => "?").join(",")})`).all(...refs.map((r) => r.id));
}

export function save(inst: Instance, input: SaveInput, actorName?: string): PostDTO {
  const t = inst.now();
  const existing = input.id ? inst.db.query<PostRow, [string]>("SELECT * FROM posts WHERE id = ?").get(input.id) : null;
  if (input.id && !existing) throw new UserError("Post not found", "NOT_FOUND");
  if (existing && (existing.status === "published" || existing.status === "publishing")) throw new UserError("This post is already published and cannot be changed.", "CONFLICT");
  for (const id of input.channels) platform(id);

  let status: PostStatus = "draft";
  let at: number | null = input.scheduledAt ?? existing?.scheduled_at ?? null;
  if (input.action !== "draft") {
    const errs = problems(inst, input);
    if (errs.length) throw new UserError(errs.join(" "));
    status = "scheduled";
    if (input.action === "now") at = t;
    else if (input.action === "queue") at = nextSlot(inst, input.channels, t, input.id);
    else {
      if (!at) throw new UserError("Pick a date and time.");
      if (at < t - 60_000) throw new UserError("That time is in the past. Pick a later time or use Publish now.");
    }
  }

  const id = existing?.id ?? newId();
  inst.db.transaction(() => {
    if (existing) {
      inst.db.query("UPDATE posts SET status = ?, text = ?, thread = ?, first_comment = ?, scheduled_at = ?, fail_reason = NULL, updated_at = ? WHERE id = ?")
        .run(status, input.text, JSON.stringify(input.thread ?? []), input.firstComment ?? null, at, t, id);
    } else {
      inst.db.query("INSERT INTO posts (id, status, text, thread, first_comment, scheduled_at, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(id, status, input.text, JSON.stringify(input.thread ?? []), input.firstComment ?? null, at, actorName ?? null, t, t);
    }
    inst.db.query("DELETE FROM post_targets WHERE post_id = ?").run(id);
    for (const ch of input.channels) {
      inst.db.query("INSERT INTO post_targets (post_id, channel_id, text_override) VALUES (?, ?, ?)").run(id, ch, input.overrides?.[ch] ?? null);
    }
    inst.db.query("DELETE FROM post_media WHERE post_id = ?").run(id);
    for (const [i, m] of (input.media ?? []).entries()) {
      inst.db.query("INSERT OR IGNORE INTO post_media (post_id, media_id, position, alt) VALUES (?, ?, ?, ?)").run(id, m.id, i, m.alt ?? null);
    }
  })();

  if (status === "scheduled") inst.jobs.enqueue("post.publish", { postId: id }, { runAt: at!, dedupeKey: `post:${id}`, maxAttempts: 4 });
  else inst.jobs.cancel(`post:${id}`);
  return get(inst, id);
}

export function remove(inst: Instance, id: string) {
  const p = get(inst, id);
  if (p.status === "publishing") throw new UserError("This post is being published right now.", "CONFLICT");
  inst.jobs.cancel(`post:${id}`);
  inst.db.query("DELETE FROM posts WHERE id = ?").run(id);
  inst.db.query("DELETE FROM metrics WHERE post_id = ?").run(id);
  return { ok: true };
}

/** Drag and drop on the calendar. */
export function move(inst: Instance, id: string, at: number) {
  const p = get(inst, id);
  if (p.status === "published" || p.status === "publishing") throw new UserError("Published posts stay where they are.", "CONFLICT");
  if (p.status === "scheduled" && at < inst.now() - 60_000) throw new UserError("That time is in the past.");
  inst.db.query("UPDATE posts SET scheduled_at = ?, updated_at = ? WHERE id = ?").run(at, inst.now(), id);
  if (p.status === "scheduled") inst.jobs.enqueue("post.publish", { postId: id }, { runAt: at, dedupeKey: `post:${id}`, maxAttempts: 4 });
  return get(inst, id);
}

export function retry(inst: Instance, id: string) {
  const p = get(inst, id);
  if (p.status !== "failed") throw new UserError("Only failed posts can be retried.", "CONFLICT");
  inst.db.query("UPDATE post_targets SET status = 'pending', error = NULL WHERE post_id = ? AND status != 'published'").run(id);
  inst.db.query("UPDATE posts SET status = 'scheduled', fail_reason = NULL, scheduled_at = ?, updated_at = ? WHERE id = ?").run(inst.now(), inst.now(), id);
  inst.jobs.enqueue("post.publish", { postId: id }, { runAt: inst.now(), dedupeKey: `post:${id}`, maxAttempts: 4 });
  return get(inst, id);
}

/** Posting times for each channel, falling back to the default time. */
function timesFor(inst: Instance, ids: string[]): string[] {
  const set = new Set<string>();
  for (const id of ids) for (const t of channels.describe(inst, id).postingTimes) set.add(t);
  if (!set.size) set.add(general(inst).defaultTime);
  return [...set].sort();
}

function taken(inst: Instance, ids: string[], exceptPost?: string): Set<number> {
  if (!ids.length) return new Set();
  const rows = inst.db.query<{ scheduled_at: number }, string[]>(
    `SELECT DISTINCT p.scheduled_at FROM posts p JOIN post_targets t ON t.post_id = p.id WHERE p.status IN ('scheduled','publishing') AND t.channel_id IN (${ids.map(() => "?").join(",")}) AND p.id != ?`)
    .all(...ids, exceptPost ?? "");
  return new Set(rows.map((r) => Math.floor(r.scheduled_at / 60_000)));
}

/** The next posting time for these channels that no scheduled post uses yet. */
export function nextSlot(inst: Instance, ids: string[], after: number, exceptPost?: string): number {
  const zone = tz(inst);
  const times = timesFor(inst, ids);
  const used = taken(inst, ids, exceptPost);
  const start = zoned(after, zone).date;
  for (let d = 0; d < 120; d++) {
    const date = addDays(start, d);
    for (const time of times) {
      const ms = fromZoned(date, time, zone);
      if (ms > after + 60_000 && !used.has(Math.floor(ms / 60_000))) return ms;
    }
  }
  throw new UserError("No free posting time in the next 120 days. Add more posting times.");
}

/** Free posting times on a day, for "Open times" in the queue. */
export function openTimes(inst: Instance, date: string, ids: string[]): { time: string; at: number; channels: string[] }[] {
  const zone = tz(inst);
  const out: { time: string; at: number; channels: string[] }[] = [];
  const now = inst.now();
  const byTime = new Map<string, string[]>();
  for (const id of ids) for (const t of channels.describe(inst, id).postingTimes) byTime.set(t, [...(byTime.get(t) ?? []), id]);
  for (const [time, chs] of [...byTime].sort()) {
    const at = fromZoned(date, time, zone);
    if (at <= now) continue;
    const used = taken(inst, chs);
    if (!used.has(Math.floor(at / 60_000))) out.push({ time, at, channels: chs });
  }
  return out;
}
