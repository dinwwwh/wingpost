import type { Database } from "bun:sqlite";
import type { Actor } from "./auth/provider";
import { SCOPE_LABEL } from "./scopes";

export const AUDIT_RETENTION_MS = 90 * 86400_000;

export type AuditEntry = { id: number; at: number; actorKind: string; actorId: string | null; actor: string; action: string; target: string | null; summary: string };

/** "iPhone (Read and draft)", "MCP token Claude (Full access)", or "System". */
export function actorLabel(a: Actor | null | undefined): { kind: string; id: string | null; label: string } {
  if (!a) return { kind: "system", id: null, label: "System" };
  const scope = SCOPE_LABEL[a.scope];
  return a.kind === "token" ? { kind: "token", id: a.id, label: `Token “${a.name}” (${scope})` } : { kind: "session", id: a.id, label: `${a.name} (${scope})` };
}

/**
 * Who did what, readable by anyone with access. Summaries are short sentences and never
 * contain secret values.
 */
export class Audit {
  private writes = 0;
  constructor(private db: Database, private now: () => number = Date.now) {}

  add(actor: Actor | null | undefined, action: string, summary: string, target?: string) {
    const a = actorLabel(actor);
    this.db.query("INSERT INTO audit (at, actor_kind, actor_id, actor_label, action, target, summary) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(this.now(), a.kind, a.id, a.label, action, target ?? null, summary.slice(0, 500));
    if (++this.writes % 200 === 0) this.prune();
  }

  list(opts: { before?: number; limit?: number; action?: string; actorId?: string; q?: string } = {}): AuditEntry[] {
    const where = ["at >= ?"];
    const args: (string | number)[] = [this.now() - AUDIT_RETENTION_MS];
    if (opts.before) { where.push("id < ?"); args.push(opts.before); }
    if (opts.action) { where.push("action LIKE ?"); args.push(opts.action.replace(/\*$/, "%")); }
    if (opts.actorId) { where.push("actor_id = ?"); args.push(opts.actorId); }
    if (opts.q) { where.push("(summary LIKE ? OR actor_label LIKE ?)"); args.push(`%${opts.q}%`, `%${opts.q}%`); }
    return this.db.query<any, (string | number)[]>(`SELECT * FROM audit WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT ${Math.min(opts.limit ?? 50, 200)}`).all(...args)
      .map((r) => ({ id: r.id, at: r.at, actorKind: r.actor_kind, actorId: r.actor_id, actor: r.actor_label, action: r.action, target: r.target, summary: r.summary }));
  }

  prune() { return this.db.query("DELETE FROM audit WHERE at < ?").run(this.now() - AUDIT_RETENTION_MS).changes; }
}
