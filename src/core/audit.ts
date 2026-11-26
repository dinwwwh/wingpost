import { and, desc, eq, gte, like, lt, or, type SQL } from 'drizzle-orm'

import type { Actor } from './auth/provider'
import type { DB } from './db'
import { audit } from './schema'
import { SCOPE_LABEL } from './scopes'
import { shift } from './time'

const AUDIT_RETENTION_MS = 90 * 86400_000

export type AuditEntry = {
  id: number
  at: Date
  actorKind: string
  actorId: string | null
  actor: string
  action: string
  target: string | null
  summary: string
}

/** "iPhone (Read and draft)", "MCP token Claude (Full access)", or "System". */
export function actorLabel(a: Actor | null | undefined): {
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
  private writes = 0
  constructor(
    private db: DB,
    private now: () => Date = () => new Date(),
  ) {}

  add(actor: Actor | null | undefined, action: string, summary: string, target?: string) {
    const a = actorLabel(actor)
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
    if (++this.writes % 200 === 0) this.prune()
  }

  list(
    opts: { before?: number; limit?: number; action?: string; actorId?: string; q?: string } = {},
  ): AuditEntry[] {
    const where: (SQL | undefined)[] = [gte(audit.at, shift(this.now(), -AUDIT_RETENTION_MS))]
    if (opts.before) where.push(lt(audit.id, opts.before))
    if (opts.action) where.push(like(audit.action, opts.action.replace(/\*$/, '%')))
    if (opts.actorId) where.push(eq(audit.actorId, opts.actorId))
    if (opts.q)
      where.push(or(like(audit.summary, `%${opts.q}%`), like(audit.actorLabel, `%${opts.q}%`)))
    return this.db
      .select()
      .from(audit)
      .where(and(...where))
      .orderBy(desc(audit.id))
      .limit(Math.min(opts.limit ?? 50, 200))
      .all()
      .map(({ actorLabel, ...r }) => ({ ...r, actor: actorLabel }))
  }

  prune() {
    return this.db
      .delete(audit)
      .where(lt(audit.at, shift(this.now(), -AUDIT_RETENTION_MS)))
      .returning({ id: audit.id })
      .all().length
  }
}
