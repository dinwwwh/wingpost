import { AuthExpiredError, graphemes, jsonOrThrow, type Metrics, type Platform, type PlatformCtx, type RemoteReply } from "./types";

type Session = { did: string; handle: string; accessJwt: string; refreshJwt: string; pds: string };
const DEFAULT_PDS = "https://bsky.social";
const enc = new TextEncoder();

async function login(ctx: PlatformCtx): Promise<Session> {
  const identifier = (ctx.keys.handle ?? "").replace(/^@/, "").trim();
  const password = (ctx.keys.appPassword ?? "").trim();
  if (!identifier || !password) throw new AuthExpiredError("Add your Bluesky handle and app password");
  const pdsHint = ctx.keys.pds?.trim() || DEFAULT_PDS;
  const res = await ctx.fetch(`${pdsHint}/xrpc/com.atproto.server.createSession`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ identifier, password }),
  });
  if (res.status === 401) throw new AuthExpiredError("Bluesky rejected the handle or app password");
  const b = await jsonOrThrow(res, "Bluesky sign-in");
  const pds = b.didDoc?.service?.find((s: any) => s.type === "AtprotoPersonalDataServer")?.serviceEndpoint ?? pdsHint;
  const s: Session = { did: b.did, handle: b.handle, accessJwt: b.accessJwt, refreshJwt: b.refreshJwt, pds };
  ctx.saveToken(s);
  return s;
}

/** Swaps the refresh token for a new session; falls back to signing in again. Sign-ins are rate limited, refreshes are not. */
async function refresh(ctx: PlatformCtx, old: Session): Promise<Session> {
  if (old.refreshJwt) {
    const res = await ctx.fetch(`${old.pds}/xrpc/com.atproto.server.refreshSession`, { method: "POST", headers: { authorization: `Bearer ${old.refreshJwt}` } });
    if (res.ok) {
      const b = await res.json();
      const s: Session = { ...old, accessJwt: b.accessJwt, refreshJwt: b.refreshJwt ?? old.refreshJwt, handle: b.handle ?? old.handle };
      ctx.saveToken(s);
      return s;
    }
  }
  ctx.token = undefined;
  return login(ctx);
}

async function session(ctx: PlatformCtx): Promise<Session> {
  return (ctx.token as Session | undefined)?.accessJwt ? ctx.token : login(ctx);
}

/** Calls an XRPC method, refreshing the session once on an expired token. */
async function xrpc(ctx: PlatformCtx, method: string, opts: { query?: Record<string, string | string[]>; body?: unknown; raw?: Blob; mime?: string } = {}): Promise<any> {
  let s = await session(ctx);
  for (let attempt = 0; attempt < 2; attempt++) {
    const url = new URL(`${s.pds}/xrpc/${method}`);
    for (const [k, v] of Object.entries(opts.query ?? {})) for (const x of [v].flat()) url.searchParams.append(k, x);
    const headers: Record<string, string> = { authorization: `Bearer ${s.accessJwt}` };
    let body: BodyInit | undefined;
    if (opts.raw) { body = opts.raw; headers["content-type"] = opts.mime ?? "application/octet-stream"; }
    else if (opts.body !== undefined) { body = JSON.stringify(opts.body); headers["content-type"] = "application/json"; }
    const res = await ctx.fetch(url, { method: body ? "POST" : "GET", headers, body });
    if ((res.status === 400 || res.status === 401) && attempt === 0) {
      const peek = await res.clone().json().catch(() => ({}));
      if (peek?.error === "ExpiredToken" || peek?.error === "InvalidToken" || res.status === 401) {
        s = await refresh(ctx, s);
        continue;
      }
    }
    return jsonOrThrow(res, `Bluesky ${method}`);
  }
}

type Facet = { index: { byteStart: number; byteEnd: number }; features: any[] };

/** Links, #tags and @mentions as rich-text facets (byte offsets in UTF-8). */
export async function detectFacets(ctx: PlatformCtx | null, text: string): Promise<Facet[]> {
  const facets: Facet[] = [];
  const byteAt = (i: number) => enc.encode(text.slice(0, i)).length;
  const add = (start: number, end: number, feature: any) => facets.push({ index: { byteStart: byteAt(start), byteEnd: byteAt(end) }, features: [feature] });
  for (const m of text.matchAll(/https?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]]/g)) add(m.index!, m.index! + m[0].length, { $type: "app.bsky.richtext.facet#link", uri: m[0] });
  for (const m of text.matchAll(/(^|\s)#([^\s#.,;:!?]+)/g)) {
    const start = m.index! + m[1].length;
    add(start, start + 1 + m[2].length, { $type: "app.bsky.richtext.facet#tag", tag: m[2] });
  }
  if (ctx) {
    for (const m of text.matchAll(/(^|\s)@([a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/g)) {
      try {
        const r = await xrpc(ctx, "com.atproto.identity.resolveHandle", { query: { handle: m[2] } });
        const start = m.index! + m[1].length;
        add(start, start + 1 + m[2].length, { $type: "app.bsky.richtext.facet#mention", did: r.did });
      } catch {}
    }
  }
  return facets.sort((a, b) => a.index.byteStart - b.index.byteStart);
}

const postUrl = (handle: string, uri: string) => `https://bsky.app/profile/${handle}/post/${uri.split("/").pop()}`;

export const bluesky: Platform = {
  id: "bluesky", name: "Bluesky", short: "bs", limit: 300, count: graphemes,
  docs: "https://bsky.app/settings/app-passwords",
  about: "Post to Bluesky with an app password.",
  hint: "No developer app needed. Create an app password in your Bluesky settings.",
  fields: [
    { key: "handle", label: "Handle", placeholder: "you.bsky.social", secret: false },
    { key: "appPassword", label: "App password", placeholder: "xxxx-xxxx-xxxx-xxxx", secret: true },
  ],
  oauth: false, threads: true, firstComment: true,
  media: { maxImages: 4, video: false, maxImageBytes: 1_000_000 },

  async test(ctx) {
    ctx.token = undefined;
    const s = await login(ctx);
    const p = await xrpc(ctx, "app.bsky.actor.getProfile", { query: { actor: s.did } }).catch(() => ({}));
    return { id: s.did, name: p.displayName || s.handle, handle: "@" + s.handle };
  },

  async publish(ctx, parts, firstComment) {
    const s = await session(ctx);
    let root: { uri: string; cid: string } | null = null;
    let parent: { uri: string; cid: string } | null = null;
    const uris: string[] = [];
    const all = [...parts, ...(firstComment ? [{ text: firstComment, media: [] }] : [])];
    for (const part of all) {
      const record: any = { $type: "app.bsky.feed.post", text: part.text, createdAt: new Date().toISOString(), langs: undefined };
      const facets = await detectFacets(ctx, part.text);
      if (facets.length) record.facets = facets;
      const images = part.media.filter((m) => m.kind === "image").slice(0, 4);
      if (images.length) {
        const out = [];
        for (const img of images) {
          const up = await xrpc(ctx, "com.atproto.repo.uploadBlob", { raw: img.file, mime: img.mime });
          out.push({ alt: img.alt || "", image: up.blob });
        }
        record.embed = { $type: "app.bsky.embed.images", images: out };
      }
      if (root && parent) record.reply = { root, parent };
      const r = await xrpc(ctx, "com.atproto.repo.createRecord", { body: { repo: s.did, collection: "app.bsky.feed.post", record } });
      const ref = { uri: r.uri, cid: r.cid };
      if (!root) root = ref;
      parent = ref;
      uris.push(r.uri);
    }
    return { id: uris[0], url: postUrl(s.handle, uris[0]), parts: uris };
  },

  async fetchReplies(ctx, since) {
    const s = await session(ctx);
    const out: RemoteReply[] = [];
    // Newest first, in pages: keep going until a page reaches back past `since`.
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const r = await xrpc(ctx, "app.bsky.notification.listNotifications", { query: { limit: "100", reasons: ["reply", "mention", "quote"], ...(cursor ? { cursor } : {}) } });
      let older = false;
      for (const n of r.notifications ?? []) {
        const at = Date.parse(n.indexedAt ?? n.record?.createdAt);
        if (at < since) { older = true; continue; }
        if (!["reply", "mention", "quote"].includes(n.reason)) continue;
        const rootUri = n.record?.reply?.root?.uri ?? n.uri;
        const parentUri = n.record?.reply?.parent?.uri;
        out.push({
          remoteId: n.uri,
          threadKey: `bluesky:${n.author?.did}:${rootUri}`,
          postRemoteId: rootUri?.includes(s.did) ? rootUri : parentUri,
          authorName: n.author?.displayName || n.author?.handle,
          authorHandle: "@" + n.author?.handle,
          text: n.record?.text ?? "",
          createdAt: at,
          replyRef: JSON.stringify({ uri: n.uri, cid: n.cid, root: n.record?.reply?.root ?? { uri: n.uri, cid: n.cid } }),
        });
      }
      cursor = r.cursor;
      if (older || !cursor || !r.notifications?.length) break;
    }
    return out;
  },

  async reply(ctx, replyRef, text) {
    const s = await session(ctx);
    const ref = JSON.parse(replyRef);
    const record: any = { $type: "app.bsky.feed.post", text, createdAt: new Date().toISOString(), reply: { root: ref.root, parent: { uri: ref.uri, cid: ref.cid } } };
    const facets = await detectFacets(ctx, text);
    if (facets.length) record.facets = facets;
    const r = await xrpc(ctx, "com.atproto.repo.createRecord", { body: { repo: s.did, collection: "app.bsky.feed.post", record } });
    return { id: r.uri };
  },

  async metrics(ctx, ids) {
    const out: Record<string, Metrics> = {};
    for (let i = 0; i < ids.length; i += 25) {
      const r = await xrpc(ctx, "app.bsky.feed.getPosts", { query: { uris: ids.slice(i, i + 25) } });
      for (const p of r.posts ?? []) out[p.uri] = { impressions: 0, likes: p.likeCount ?? 0, reposts: (p.repostCount ?? 0) + (p.quoteCount ?? 0), replies: p.replyCount ?? 0, clicks: 0 };
    }
    return out;
  },
};
