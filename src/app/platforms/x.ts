import { oauth1Header, type OAuth1Keys } from "./oauth1";
import { AuthExpiredError, graphemes, jsonOrThrow, type MediaFile, type Metrics, type Platform, type PlatformCtx, type RemoteReply } from "./types";

const API = "https://api.x.com/2";
const UPLOAD = "https://upload.twitter.com/1.1/media/upload.json";

const keysOf = (ctx: PlatformCtx): OAuth1Keys => {
  const k = ctx.keys;
  if (!k.apiKey || !k.apiSecret || !k.accessToken || !k.accessSecret) throw new AuthExpiredError("Add all four X keys");
  return { consumerKey: k.apiKey.trim(), consumerSecret: k.apiSecret.trim(), token: k.accessToken.trim(), tokenSecret: k.accessSecret.trim() };
};

async function call(ctx: PlatformCtx, method: string, url: string, body?: unknown, what = "X request"): Promise<any> {
  const headers: Record<string, string> = { authorization: oauth1Header(method, url, keysOf(ctx)) };
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await ctx.fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  if (res.status === 401) throw new AuthExpiredError("X rejected the keys. Check them or regenerate the access token.");
  return jsonOrThrow(res, what);
}

async function upload(ctx: PlatformCtx, form: FormData | URLSearchParams, signed: Record<string, string> = {}): Promise<any> {
  const res = await ctx.fetch(UPLOAD, { method: "POST", headers: { authorization: oauth1Header("POST", UPLOAD, keysOf(ctx), signed) }, body: form });
  if (res.status === 401) throw new AuthExpiredError("X rejected the keys");
  return jsonOrThrow(res, "X media upload");
}

async function uploadMedia(ctx: PlatformCtx, m: MediaFile): Promise<string> {
  if (m.kind === "image" && m.size < 5_000_000) {
    const fd = new FormData();
    fd.append("media", m.file, m.name);
    const r = await upload(ctx, fd);
    if (m.alt) await call(ctx, "POST", "https://upload.twitter.com/1.1/media/metadata/create.json", { media_id: r.media_id_string, alt_text: { text: m.alt.slice(0, 1000) } }, "X alt text").catch(() => {});
    return r.media_id_string;
  }
  // Chunked upload for video and large images.
  const category = m.kind === "video" ? "tweet_video" : "tweet_image";
  const init = { command: "INIT", total_bytes: String(m.size), media_type: m.mime, media_category: category };
  const r = await upload(ctx, new URLSearchParams(init), init);
  const id = r.media_id_string;
  const CHUNK = 4 * 1024 * 1024;
  for (let i = 0, seg = 0; i < m.size; i += CHUNK, seg++) {
    const fd = new FormData();
    fd.append("command", "APPEND"); fd.append("media_id", id); fd.append("segment_index", String(seg));
    fd.append("media", m.file.slice(i, i + CHUNK));
    await upload(ctx, fd);
  }
  const fin = { command: "FINALIZE", media_id: id };
  let st = await upload(ctx, new URLSearchParams(fin), fin);
  for (let n = 0; st.processing_info && st.processing_info.state !== "succeeded" && n < 60; n++) {
    if (st.processing_info.state === "failed") throw new Error(`X could not process ${m.name}: ${st.processing_info.error?.message ?? "unknown error"}`);
    await Bun.sleep((st.processing_info.check_after_secs ?? 2) * 1000);
    const q = `${UPLOAD}?command=STATUS&media_id=${id}`;
    const res = await ctx.fetch(q, { headers: { authorization: oauth1Header("GET", q, keysOf(ctx)) } });
    st = await jsonOrThrow(res, "X media status");
  }
  return id;
}

/** X counts every URL as 23 characters. */
export function countX(text: string): number {
  let n = 0;
  const urlRe = /https?:\/\/\S+/g;
  let last = 0;
  for (const m of text.matchAll(urlRe)) { n += graphemes(text.slice(last, m.index)) + 23; last = m.index! + m[0].length; }
  return n + graphemes(text.slice(last));
}

export const x: Platform = {
  id: "x", name: "X", short: "X", limit: 280, count: countX,
  docs: "https://developer.x.com/en/portal/dashboard",
  about: "Post text, images and threads to your X account.",
  hint: "Create a project in the X developer portal, set the app to read and write, then generate an access token and secret for your account.",
  fields: [
    { key: "apiKey", label: "API key", secret: true },
    { key: "apiSecret", label: "API key secret", secret: true },
    { key: "accessToken", label: "Access token", secret: true },
    { key: "accessSecret", label: "Access token secret", secret: true },
  ],
  oauth: false, threads: true, firstComment: true,
  media: { maxImages: 4, video: true },

  async test(ctx) {
    const r = await call(ctx, "GET", `${API}/users/me`, undefined, "X account check");
    ctx.saveToken({ userId: r.data.id, username: r.data.username });
    return { id: r.data.id, name: r.data.name, handle: "@" + r.data.username };
  },

  async publish(ctx, parts, firstComment, progress) {
    const ids = [...progress.done];
    const all = [...parts, ...(firstComment ? [{ text: firstComment, media: [] }] : [])];
    for (const [i, part] of all.entries()) {
      if (ids[i]) continue; // already live from an earlier try
      const body: any = { text: part.text };
      if (part.media.length) {
        const videos = part.media.filter((m) => m.kind === "video");
        const chosen = videos.length ? videos.slice(0, 1) : part.media.slice(0, 4);
        body.media = { media_ids: [] as string[] };
        for (const m of chosen) body.media.media_ids.push(await uploadMedia(ctx, m));
      }
      if (i > 0) body.reply = { in_reply_to_tweet_id: ids[i - 1] };
      progress.sending(i);
      const r = await call(ctx, "POST", `${API}/tweets`, body, "X post");
      ids[i] = r.data.id;
      progress.created(i, r.data.id);
    }
    const user = ctx.token?.username ?? "i";
    return { id: ids[0], url: `https://x.com/${user}/status/${ids[0]}`, parts: ids };
  },

  async fetchReplies(ctx, since) {
    let uid = ctx.token?.userId;
    if (!uid) uid = (await this.test(ctx)).id;
    const base = `${API}/users/${uid}/mentions?max_results=100&tweet.fields=created_at,conversation_id,in_reply_to_user_id,referenced_tweets&expansions=author_id&user.fields=name,username&start_time=${new Date(Math.max(since, Date.now() - 6 * 86400_000)).toISOString()}`;
    const out: RemoteReply[] = [];
    // Newest first, in pages: follow them so a busy day is not cut off at the first page.
    let token: string | undefined;
    for (let page = 0; page < 10; page++) {
      const r = await call(ctx, "GET", token ? `${base}&pagination_token=${encodeURIComponent(token)}` : base, undefined, "X mentions");
      const users = new Map<string, any>((r.includes?.users ?? []).map((u: any) => [u.id, u]));
      for (const t of r.data ?? []) {
        const u = users.get(t.author_id) ?? {};
        out.push({
          remoteId: t.id, threadKey: `x:${t.author_id}:${t.conversation_id}`, postRemoteId: t.conversation_id,
          authorName: u.name ?? "Someone", authorHandle: u.username ? "@" + u.username : undefined,
          text: t.text, createdAt: Date.parse(t.created_at), replyRef: t.id,
        });
      }
      token = r.meta?.next_token;
      if (!token) break;
    }
    return out;
  },

  async reply(ctx, replyRef, text) {
    const r = await call(ctx, "POST", `${API}/tweets`, { text, reply: { in_reply_to_tweet_id: replyRef } }, "X reply");
    return { id: r.data.id };
  },

  async metrics(ctx, ids) {
    const out: Record<string, Metrics> = {};
    for (let i = 0; i < ids.length; i += 100) {
      const r = await call(ctx, "GET", `${API}/tweets?ids=${ids.slice(i, i + 100).join(",")}&tweet.fields=public_metrics`, undefined, "X metrics");
      for (const t of r.data ?? []) {
        const m = t.public_metrics ?? {};
        out[t.id] = { impressions: m.impression_count ?? 0, likes: m.like_count ?? 0, reposts: (m.retweet_count ?? 0) + (m.quote_count ?? 0), replies: m.reply_count ?? 0, clicks: 0 };
      }
    }
    return out;
  },
};
