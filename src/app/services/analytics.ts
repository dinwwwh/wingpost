import type { Instance } from "../../core/instance";
import { platform } from "../platforms";
import { addDays, zoned } from "../time";
import * as channels from "./channels";
import { tz } from "./settings";

/** Refreshes metrics for posts published in the last 30 days. */
export async function syncMetrics(inst: Instance, onlyPost?: string) {
  const since = inst.now() - 30 * 86400_000;
  const rows = inst.db.query<{ post_id: string; channel_id: string; remote_id: string }, [number, string, string]>(
    "SELECT post_id, channel_id, remote_id FROM post_targets WHERE status = 'published' AND published_at >= ? AND remote_id IS NOT NULL AND (? = '' OR post_id = ?)").all(since, onlyPost ?? "", onlyPost ?? "");
  const byCh = new Map<string, typeof rows>();
  for (const r of rows) byCh.set(r.channel_id, [...(byCh.get(r.channel_id) ?? []), r]);
  for (const [ch, list] of byCh) {
    const p = platform(ch);
    if (!p.metrics) continue;
    try {
      const m = await p.metrics(channels.ctxFor(inst, ch), list.map((r) => r.remote_id));
      for (const r of list) {
        const v = m[r.remote_id];
        if (!v) continue;
        inst.db.query("INSERT INTO metrics (post_id, channel_id, impressions, likes, reposts, replies, clicks, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(post_id, channel_id) DO UPDATE SET impressions = excluded.impressions, likes = excluded.likes, reposts = excluded.reposts, replies = excluded.replies, clicks = excluded.clicks, fetched_at = excluded.fetched_at")
          .run(r.post_id, ch, v.impressions, v.likes, v.reposts, v.replies, v.clicks, inst.now());
      }
    } catch (e) { inst.log.warn(`metrics ${ch}`, e instanceof Error ? e.message : e); }
  }
}

type Row = { post_id: string; channel_id: string; published_at: number; text: string; impressions: number | null; likes: number | null; reposts: number | null; replies: number | null; clicks: number | null };

const BLOCKS = [[6, 9], [9, 12], [12, 15], [15, 18], [18, 21], [21, 24]] as const;
const DOWS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

export function report(inst: Instance, opts: { days: 7 | 30 | 90; channel?: string }) {
  const zone = tz(inst);
  const now = inst.now();
  const from = now - opts.days * 86400_000;
  const prevFrom = from - opts.days * 86400_000;
  const all = inst.db.query<Row, [number]>(
    `SELECT t.post_id, t.channel_id, t.published_at, COALESCE(t.text_override, p.text) AS text, m.impressions, m.likes, m.reposts, m.replies, m.clicks
     FROM post_targets t JOIN posts p ON p.id = t.post_id LEFT JOIN metrics m ON m.post_id = t.post_id AND m.channel_id = t.channel_id
     WHERE t.status = 'published' AND t.published_at >= ?`).all(prevFrom)
    .filter((r) => !opts.channel || r.channel_id === opts.channel);
  const cur = all.filter((r) => r.published_at >= from);
  const prev = all.filter((r) => r.published_at < from);
  const eng = (r: Row) => (r.likes ?? 0) + (r.reposts ?? 0) + (r.replies ?? 0) + (r.clicks ?? 0);
  const sum = (rs: Row[], f: (r: Row) => number) => rs.reduce((a, r) => a + f(r), 0);
  const kpi = (rs: Row[]) => {
    const impr = sum(rs, (r) => r.impressions ?? 0), e = sum(rs, eng);
    return { posts: new Set(rs.map((r) => r.post_id)).size, impressions: impr, engagements: e, rate: impr ? e / impr : 0, replies: sum(rs, (r) => r.replies ?? 0) };
  };
  const k = kpi(cur), kp = kpi(prev);

  const startDate = zoned(from, zone).date;
  const days: { date: string; impressions: number; engagements: number }[] = [];
  for (let i = 1; i <= opts.days; i++) days.push({ date: addDays(startDate, i), impressions: 0, engagements: 0 });
  const dayIdx = new Map(days.map((d, i) => [d.date, i]));
  const heat = DOWS.map(() => BLOCKS.map(() => 0));
  for (const r of cur) {
    const z = zoned(r.published_at, zone);
    const i = dayIdx.get(z.date);
    if (i !== undefined) { days[i].impressions += r.impressions ?? 0; days[i].engagements += eng(r); }
    const dow = (new Date(z.date + "T00:00:00Z").getUTCDay() + 6) % 7;
    const b = BLOCKS.findIndex(([a, c]) => z.hour >= a && z.hour < c);
    if (b >= 0) heat[dow][b] += eng(r);
  }

  const byChannel = channels.list(inst).filter((c) => c.enabled || cur.some((r) => r.channel_id === c.id)).map((c) => {
    const rs = cur.filter((r) => r.channel_id === c.id);
    const x = kpi(rs);
    return { id: c.id, name: c.name, short: c.short, ...x };
  });

  const top = [...cur].sort((a, b) => eng(b) - eng(a) || (b.impressions ?? 0) - (a.impressions ?? 0)).slice(0, 5)
    .map((r) => ({ postId: r.post_id, channelId: r.channel_id, text: r.text, at: r.published_at, impressions: r.impressions ?? 0, engagements: eng(r) }));

  return { kpis: { current: k, previous: kp }, days, heat: { dows: DOWS, blocks: BLOCKS.map(([a, b]) => `${a}–${b}`), cells: heat }, byChannel, top, hasImpressions: cur.some((r) => (r.impressions ?? 0) > 0) };
}
