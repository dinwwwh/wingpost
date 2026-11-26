import { newId } from "../../core/auth/tokens";
import type { Instance } from "../../core/instance";
import { platform } from "../platforms";
import * as channels from "./channels";
import { UserError } from "./context";
import { general } from "./settings";

type Row = { id: string; channel_id: string; remote_id: string; thread_key: string; post_id: string | null; post_text: string | null; author_name: string; author_handle: string | null; text: string; mine: number; reply_ref: string | null; created_at: number; read: number; done: number };

/** Pulls new replies from every connected channel that supports it. */
export async function sync(inst: Instance): Promise<number> {
  let added = 0;
  for (const ch of channels.usable(inst)) {
    const p = platform(ch.id);
    if (!p.fetchReplies || ch.status === "expired") continue;
    const since = inst.settings.get(`inbox:since:${ch.id}`, inst.now() - 7 * 86400_000);
    try {
      const items = await p.fetchReplies(channels.ctxFor(inst, ch.id), since);
      for (const it of items) {
        const post = it.postRemoteId ? inst.db.query<{ post_id: string; text: string }, [string, string]>(
          "SELECT t.post_id, COALESCE(t.text_override, p.text) AS text FROM post_targets t JOIN posts p ON p.id = t.post_id WHERE t.channel_id = ?2 AND (t.remote_id = ?1 OR t.remote_parts LIKE '%' || ?1 || '%')")
          .get(it.postRemoteId, ch.id) : null;
        const r = inst.db.query("INSERT OR IGNORE INTO inbox (id, channel_id, remote_id, thread_key, post_id, post_text, author_name, author_handle, text, reply_ref, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
          .run(newId(), ch.id, it.remoteId, it.threadKey, post?.post_id ?? null, post?.text ?? null, it.authorName, it.authorHandle ?? null, it.text, it.replyRef, it.createdAt);
        if (r.changes) {
          added++;
          inst.db.query("UPDATE inbox SET done = 0 WHERE thread_key = ?").run(it.threadKey);
        }
      }
      inst.settings.set(`inbox:since:${ch.id}`, inst.now() - 10 * 60_000);
    } catch (e) {
      inst.log.warn(`inbox sync ${ch.id}`, e instanceof Error ? e.message : e);
    }
  }
  return added;
}

export function threads(inst: Instance, opts: { filter?: "all" | "unread" | "done"; channel?: string } = {}) {
  const rows = inst.db.query<Row, []>("SELECT * FROM inbox ORDER BY created_at").all();
  const map = new Map<string, Row[]>();
  for (const r of rows) map.set(r.thread_key, [...(map.get(r.thread_key) ?? []), r]);
  const out = [...map.entries()].map(([key, msgs]) => {
    const theirs = msgs.filter((m) => !m.mine);
    const last = msgs[msgs.length - 1];
    const first = theirs[0] ?? msgs[0];
    return {
      key, channelId: first.channel_id, author: first.author_name, handle: first.author_handle,
      snippet: last.text.slice(0, 140), at: last.created_at,
      unread: theirs.some((m) => !m.read), done: msgs.every((m) => m.done),
      postText: first.post_text,
    };
  }).sort((a, b) => b.at - a.at);
  const counts = { all: out.filter((t) => !t.done).length, unread: out.filter((t) => t.unread && !t.done).length, done: out.filter((t) => t.done).length, byChannel: {} as Record<string, number> };
  for (const t of out) if (!t.done) counts.byChannel[t.channelId] = (counts.byChannel[t.channelId] ?? 0) + 1;
  const f = opts.filter ?? "all";
  const list = out.filter((t) => (f === "done" ? t.done : !t.done) && (f !== "unread" || t.unread) && (!opts.channel || t.channelId === opts.channel));
  return { threads: list, counts };
}

export function thread(inst: Instance, key: string) {
  const msgs = inst.db.query<Row, [string]>("SELECT * FROM inbox WHERE thread_key = ? ORDER BY created_at").all(key);
  if (!msgs.length) throw new UserError("Conversation not found", "NOT_FOUND");
  const first = msgs.find((m) => !m.mine) ?? msgs[0];
  return {
    key, channelId: first.channel_id, author: first.author_name, handle: first.author_handle, postText: first.post_text,
    done: msgs.every((m) => m.done),
    messages: msgs.map((m) => ({ id: m.id, mine: !!m.mine, author: m.author_name, text: m.text, at: m.created_at })),
  };
}

export function markRead(inst: Instance, key: string) { inst.db.query("UPDATE inbox SET read = 1 WHERE thread_key = ?").run(key); }
export function setDone(inst: Instance, key: string, done: boolean) { inst.db.query("UPDATE inbox SET done = ?, read = 1 WHERE thread_key = ?").run(done ? 1 : 0, key); }

export async function reply(inst: Instance, key: string, text: string) {
  if (!text.trim()) throw new UserError("Write a reply first.");
  const msgs = inst.db.query<Row, [string]>("SELECT * FROM inbox WHERE thread_key = ? AND mine = 0 ORDER BY created_at DESC").all(key);
  const target = msgs[0];
  if (!target?.reply_ref) throw new UserError("Conversation not found", "NOT_FOUND");
  const p = platform(target.channel_id);
  if (!p.reply) throw new UserError(`${p.name} replies are not supported yet.`);
  if (p.count(text) > p.limit) throw new UserError(`The reply is too long for ${p.name}.`);
  const r = await p.reply(channels.ctxFor(inst, p.id), target.reply_ref, text);
  inst.db.query("INSERT INTO inbox (id, channel_id, remote_id, thread_key, post_id, post_text, author_name, text, mine, created_at, read, done) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 1, 0)")
    .run(newId(), p.id, r.id, key, target.post_id, target.post_text, general(inst).workspaceName, text, inst.now());
  inst.db.query("UPDATE inbox SET read = 1 WHERE thread_key = ?").run(key);
  return thread(inst, key);
}

export const unreadCount = (inst: Instance) => threads(inst).counts.unread;
