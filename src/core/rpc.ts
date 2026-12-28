import { ORPCError, os } from '@orpc/server'

import type { Actor } from './auth/provider'
import type { DB } from './db'
import { serverError, UserError } from './errors'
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
  /** The address asking, for sign-in limits. */
  client: string
  resHeaders: Headers
}

/**
 * Every procedure. A UserError reaches the person as it is. Anything else is logged, and the
 * person is told plainly (oRPC would say only "Internal server error").
 */
export const pub = os.$context<Ctx>().use(async ({ context, path, next }) => {
  try {
    return await next()
  } catch (e) {
    if (e instanceof UserError) throw new ORPCError(e.code, { message: e.message, data: e.data })
    if (e instanceof ORPCError) throw e
    context.inst.log.error(`${path.join('.')} failed`, e)
    throw new ORPCError('INTERNAL_SERVER_ERROR', { message: serverError(e), cause: e })
  }
})

/** Needs a browser session with at least `need`. */
export const authed = (need: Scope = 'read') =>
  pub.use(async ({ context, next }) => {
    const a = context.actor
    // API tokens are for MCP only, so procedures need a browser session.
    if (a?.kind !== 'session') throw new ORPCError('UNAUTHORIZED', { message: 'Sign in first' })
    if (!allows(a.scope, need))
      throw new ORPCError('FORBIDDEN', { message: `This needs ${SCOPE_LABEL[need]} access` })
    return next({ context: { actor: a as Actor & { kind: 'session' } } })
  })

export { ORPCError }
