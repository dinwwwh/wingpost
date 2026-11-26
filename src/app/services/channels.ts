import { randomBytes } from "node:crypto";
import type { Instance } from "../../core/instance";
import { AuthExpiredError, PLATFORMS, platform, type Platform, type PlatformCtx } from "../platforms";
import { isTime } from "../time";
import { UserError } from "./context";

export type ChannelStatus = "off" | "need" | "ready" | "ok" | "expired";

type Row = {
  id: string; enabled: number; status: ChannelStatus; account_name: string | null; account_handle: string | null; account_id: string | null;
  last_test_at: number | null; last_error: string | null; posting_times: string; inbox_cursor: string | null;
};

const keysName = (id: string) => `channel:${id}:keys`;
const tokenName = (id: string) => `channel:${id}:token`;

function row(inst: Instance, id: string): Row {
  platform(id);
  let r = inst.db.query<Row, [string]>("SELECT * FROM channels WHERE id = ?").get(id);
  if (!r) {
    inst.db.query("INSERT INTO channels (id, updated_at) VALUES (?, ?)").run(id, inst.now());
    r = inst.db.query<Row, [string]>("SELECT * FROM channels WHERE id = ?").get(id)!;
  }
  return r;
}

export const keysOf = (inst: Instance, id: string) => inst.secrets.get<Record<string, string>>(keysName(id)) ?? {};
export const tokenOf = (inst: Instance, id: string) => inst.secrets.get<any>(tokenName(id));

function hasKeys(p: Platform, keys: Record<string, string>) {
  return p.fields.every((f) => (keys[f.key] ?? "").trim().length > 0);
}

function computeStatus(inst: Instance, p: Platform, r: Row): ChannelStatus {
  if (!r.enabled) return "off";
  if (r.status === "expired") return "expired";
  if (!hasKeys(p, keysOf(inst, p.id))) return "need";
  if (p.oauth && !tokenOf(inst, p.id)) return "need";
  return r.status === "ok" ? "ok" : "ready";
}

function setStatus(inst: Instance, id: string, status: ChannelStatus, extra: Partial<Pick<Row, "account_name" | "account_handle" | "account_id" | "last_error" | "last_test_at">> = {}) {
  const cols = Object.keys(extra);
  inst.db.query(`UPDATE channels SET status = ?, updated_at = ?${cols.map((c) => `, ${c} = ?`).join("")} WHERE id = ?`)
    .run(status, inst.now(), ...cols.map((c) => (extra as any)[c] ?? null), id);
}

export function ctxFor(inst: Instance, id: string): PlatformCtx {
  const ctx: PlatformCtx = {
    keys: keysOf(inst, id),
    token: tokenOf(inst, id),
    saveToken: (t) => { ctx.token = t; inst.secrets.set(tokenName(id), t); },
    fetch: inst.fetch,
    log: (m, e) => inst.log.warn(`[${id}] ${m}`, e),
  };
  return ctx;
}

export const callbackUrl = (inst: Instance, id: string) => inst.url(`oauth/${id}/callback`);

export function describe(inst: Instance, id: string) {
  const p = platform(id);
  const r = row(inst, id);
  const keys = keysOf(inst, id);
  const status = computeStatus(inst, p, r);
  return {
    id: p.id, name: p.name, short: p.short, about: p.about, hint: p.hint, docs: p.docs, limit: p.limit,
    oauth: p.oauth, threads: p.threads, firstComment: p.firstComment, media: p.media,
    callbackUrl: p.oauth ? callbackUrl(inst, id) : null,
    enabled: !!r.enabled, status,
    account: r.account_name ? { name: r.account_name, handle: r.account_handle } : null,
    lastError: r.last_error, lastTestAt: r.last_test_at,
    connected: !!tokenOf(inst, id),
    // Secret values are write-only: never returned, whatever the caller's scope.
    fields: p.fields.map((f) => ({ key: f.key, label: f.label, placeholder: f.placeholder ?? "", secret: f.secret, set: !!keys[f.key], value: f.secret ? null : keys[f.key] ?? "" })),
    keysUpdatedAt: inst.secrets.updatedAt(keysName(id)),
    postingTimes: JSON.parse(r.posting_times) as string[],
  };
}

export const list = (inst: Instance) => PLATFORMS.map((p) => describe(inst, p.id));
export const usable = (inst: Instance) => list(inst).filter((c) => c.enabled && (c.status === "ok" || c.status === "ready" || c.status === "expired"));

export function setEnabled(inst: Instance, id: string, enabled: boolean) {
  row(inst, id);
  inst.db.query("UPDATE channels SET enabled = ?, updated_at = ? WHERE id = ?").run(enabled ? 1 : 0, inst.now(), id);
  return describe(inst, id);
}

/** Saves pasted keys. Empty secret fields keep their stored value. */
export function saveKeys(inst: Instance, id: string, input: Record<string, string>) {
  const p = platform(id);
  const cur = keysOf(inst, id);
  const next: Record<string, string> = { ...cur };
  let changed = false;
  for (const f of p.fields) {
    const v = input[f.key];
    if (v === undefined) continue;
    if (f.secret && v === "") continue;
    if (next[f.key] !== v.trim()) { next[f.key] = v.trim(); changed = true; }
  }
  inst.secrets.set(keysName(id), next);
  if (changed) {
    if (!p.oauth) inst.secrets.delete(tokenName(id));
    setStatus(inst, id, "ready", { last_error: null });
  }
  return describe(inst, id);
}

export async function test(inst: Instance, id: string) {
  const p = platform(id);
  row(inst, id);
  try {
    const acc = await p.test(ctxFor(inst, id));
    setStatus(inst, id, "ok", { account_name: acc.name, account_handle: acc.handle ?? null, account_id: acc.id, last_error: null, last_test_at: inst.now() });
    return { ok: true as const, account: acc, channel: describe(inst, id) };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    setStatus(inst, id, e instanceof AuthExpiredError && tokenOf(inst, id) && p.oauth ? "expired" : "ready", { last_error: msg, last_test_at: inst.now() });
    return { ok: false as const, error: msg, channel: describe(inst, id) };
  }
}

export function markExpired(inst: Instance, id: string, reason: string) {
  setStatus(inst, id, "expired", { last_error: reason });
}

export function startOAuth(inst: Instance, id: string): string {
  const p = platform(id);
  if (!p.oauth || !p.authorizeUrl) throw new UserError(`${p.name} does not use OAuth`);
  const ctx = ctxFor(inst, id);
  if (!hasKeys(p, ctx.keys)) throw new UserError(`Add the ${p.name} keys first`);
  const state = randomBytes(18).toString("base64url");
  inst.settings.set(`oauth:${state}`, { id, exp: inst.now() + 15 * 60_000 });
  return p.authorizeUrl(ctx, callbackUrl(inst, id), state);
}

export async function finishOAuth(inst: Instance, id: string, params: URLSearchParams) {
  const p = platform(id);
  const state = params.get("state") ?? "";
  const saved = inst.settings.get<{ id: string; exp: number } | null>(`oauth:${state}`, null);
  inst.db.query("DELETE FROM settings WHERE key = ?").run(`oauth:${state}`);
  if (!saved || saved.id !== id || saved.exp < inst.now()) throw new UserError("This sign-in link expired. Start the connection again from Settings.");
  const acc = await p.callback!(ctxFor(inst, id), params, callbackUrl(inst, id));
  setStatus(inst, id, "ok", { account_name: acc.name, account_handle: acc.handle ?? null, account_id: acc.id, last_error: null, last_test_at: inst.now() });
  return acc;
}

export function setPostingTimes(inst: Instance, id: string, times: string[]) {
  row(inst, id);
  const clean = [...new Set(times.filter(isTime))].sort();
  inst.db.query("UPDATE channels SET posting_times = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(clean), inst.now(), id);
  return clean;
}

export function disconnect(inst: Instance, id: string) {
  inst.secrets.delete(tokenName(id));
  setStatus(inst, id, "ready", { account_name: null, account_handle: null, account_id: null });
  return describe(inst, id);
}
