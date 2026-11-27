import { ORPCError, os } from '@orpc/server'

import type { Actor } from './auth/provider'
import type { DB } from './db'
import { UserError } from './errors'
import type { Instance } from './instance'
import { allows, type Scope, SCOPE_LABEL } from './scopes'

/**
 * Request context. Handlers read `db`, `dataDir`, `baseUrl` and `actor` from here and never
 * open a database or decide identity themselves.
 */
export type Ctx = {
  inst: Instance
  db: DB
  dataDir: string
  baseUrl: URL
  actor: Actor | null
  req: Request
  resHeaders: Headers
}

export const pub = os.$context<Ctx>()

/** Needs a browser session with at least `need`, and turns a UserError into an oRPC error with the same message. */
export const authed = (need: Scope = 'read') =>
  pub.use(async ({ context, next }) => {
    const a = context.actor
    // API tokens are for MCP only, so procedures need a browser session.
    if (a?.kind !== 'session') throw new ORPCError('UNAUTHORIZED', { message: 'Sign in first' })
    if (!allows(a.scope, need))
      throw new ORPCError('FORBIDDEN', { message: `This needs ${SCOPE_LABEL[need]} access` })
    try {
      return await next({ context: { actor: a as Actor & { kind: 'session' } } })
    } catch (e) {
      if (e instanceof UserError) throw new ORPCError(e.code, { message: e.message })
      throw e
    }
  })

export { ORPCError }
