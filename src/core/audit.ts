import { and, desc, gte, like, lt, type SQL } from 'drizzle-orm'

import type { Actor } from './auth/provider'
import type { DB } from './db'
import type { Logger } from './log'
import { audit } from './schema'
import { SCOPE_LABEL } from './scopes'
import { shift } from './time'
import { hasWords } from './words'

const AUDIT_RETENTION_MS = 90 * 86400_000

type AuditEntry = Omit<typeof audit.$inferSelect, 'actorLabel'> & { actor: string }

/** "iPhone (Draft)", "Token “Claude” (Full)", or "System". */
function actorLabel(a: Actor | null | undefined): {
  kind: string
  id: string | null
  label: string
} {
  if (!a) return { kind: 'system', id: null, label: 'System' }
  const scope = SCOPE_LABEL[a.scope]
  return a.kind === 'token'
    ? { kind: 'token', id: a.id, label: `Token “${a.name}” (${scope})` }
    : { kind: 'session', id: a.id, label: `${a.name} (${scope})` }
}

/**
 * Who did what, readable by anyone with access. Summaries are short sentences and never
 * contain secret values.
 */
export class Audit {
  constructor(
    private db: DB,
    private now: () => Date,
    private log: Logger,
  ) {}

  /** Never fails: what it tells of is done, and an error would say it is not. */
  add(actor: Actor | null | undefined, action: string, summary: string, target?: string) {
    const a = actorLabel(actor)
    try {
      this.db
        .insert(audit)
        .values({
          at: this.now(),
          actorKind: a.kind,
          actorId: a.id,
          actorLabel: a.label,
          action,
          target: target ?? null,
          summary: summary.slice(0, 500),
        })
        .run()
    } catch (e) {
      this.log.error(`Could not write to Activity: ${a.label}: ${summary}`, e)
    }
  }

  list(opts: { before?: number; limit?: number; action?: string; q?: string } = {}): AuditEntry[] {
    const limit = opts.limit ?? 50
    const where: (SQL | undefined)[] = [gte(audit.at, shift(this.now(), -AUDIT_RETENTION_MS))]
    if (opts.action) where.push(like(audit.action, opts.action.replace(/\*$/, '%')))
    const page = (before: number | undefined, n: number) =>
      this.db
        .select()
        .from(audit)
        .where(and(...where, before ? lt(audit.id, before) : undefined))
        .orderBy(desc(audit.id))
        .limit(n)
        .all()
        .map(({ actorLabel, ...r }) => ({ ...r, actor: actorLabel }))
    // Each word must appear, in any order: "full access " and "Searcher signed" both find
    // "Signed in with Full access" by Searcher.
    const q = opts.q?.trim()
    if (!q) return page(opts.before, limit)
    const out: AuditEntry[] = []
    for (let before = opts.before, rows; out.length < limit; before = rows.at(-1)!.id) {
      rows = page(before, 500)
      out.push(...rows.filter((r) => hasWords(`${r.summary}\n${r.actor}`, q)))
      if (rows.length < 500) break
    }
    return out.slice(0, limit)
  }

  /** Run hourly: entries are kept 90 days. */
  prune() {
    this.db
      .delete(audit)
      .where(lt(audit.at, shift(this.now(), -AUDIT_RETENTION_MS)))
      .run()
  }
}
