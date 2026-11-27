export const SCOPES = ['read', 'draft', 'write', 'full'] as const
export type Scope = (typeof SCOPES)[number]

const RANK: Record<Scope, number> = { read: 0, draft: 1, write: 2, full: 3 }

export const isScope = (v: unknown): v is Scope =>
  typeof v === 'string' && (SCOPES as readonly string[]).includes(v)

/** True when a session with `have` may do something that needs `need`. */
export const allows = (have: Scope, need: Scope) => RANK[have] >= RANK[need]

export const SCOPE_LABEL: Record<Scope, string> = {
  read: 'Read only',
  draft: 'Read and draft',
  write: 'Write',
  full: 'Full access',
}
