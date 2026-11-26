import { z } from 'zod'

import { BRAND } from '../brand'
import { SESSION_COOKIE } from './auth/provider'
import { authed, ORPCError, pub } from './rpc'
import { allows, SCOPE_LABEL, SCOPES } from './scopes'

const scopeSchema = z.enum(SCOPES)

/** Core procedures: sign-in, sessions, API tokens. */
export const coreRouter = {
  auth: {
    me: pub.handler(({ context }) => ({
      signedIn: !!context.actor,
      actor: context.actor,
      baseUrl: context.baseUrl.toString(),
      product: BRAND.name,
      version: BRAND.version,
    })),
    redeem: pub
      .input(z.object({ code: z.string().min(4).max(20) }))
      .handler(({ input, context }) => {
        const { inst, req, resHeaders } = context
        if (inst.auth.tooManyAttempts())
          throw new ORPCError('TOO_MANY_REQUESTS', {
            message: 'Too many wrong codes. Wait a minute and ask the server for a new one.',
          })
        const r = inst.auth.redeemCode(input.code, req.headers.get('user-agent') ?? undefined)
        if (!r)
          throw new ORPCError('BAD_REQUEST', {
            message: 'That code is wrong or has expired. Run the command again for a new one.',
          })
        const secure = context.baseUrl.protocol === 'https:'
        inst.audit.add(
          { kind: 'session', id: r.session.id, name: r.session.name, scope: r.session.scope },
          'session.signin',
          `Signed in with an access code (${SCOPE_LABEL[r.session.scope]})`,
        )
        resHeaders.append(
          'set-cookie',
          `${SESSION_COOKIE}=${r.token}; Path=${inst.basePath}; HttpOnly; SameSite=Lax; Max-Age=${60 * 60 * 24 * 400}${secure ? '; Secure' : ''}`,
        )
        return { scope: r.session.scope, name: r.session.name }
      }),
    signOut: authed('read').handler(({ context }) => {
      if (context.actor.kind === 'session') context.inst.auth.revokeSession(context.actor.id)
      context.inst.audit.add(context.actor, 'session.signout', 'Signed out')
      context.resHeaders.append(
        'set-cookie',
        `${SESSION_COOKIE}=; Path=${context.inst.basePath}; HttpOnly; SameSite=Lax; Max-Age=0`,
      )
      return { ok: true }
    }),
  },
  access: {
    sessions: authed('read').handler(({ context }) =>
      context.inst.auth.listSessions().map((s) => ({
        id: s.id,
        name: s.name,
        scope: s.scope,
        scopeLabel: SCOPE_LABEL[s.scope],
        createdAt: s.createdAt,
        lastSeenAt: s.lastSeenAt,
        current: context.actor.kind === 'session' && context.actor.id === s.id,
      })),
    ),
    revoke: authed('full')
      .input(z.object({ id: z.string() }))
      .handler(({ input, context }) => {
        const s = context.inst.auth.session(input.id)
        context.inst.auth.revokeSession(input.id)
        context.inst.audit.add(
          context.actor,
          'session.revoke',
          `Revoked the session “${s?.name ?? input.id}”`,
          input.id,
        )
        return { ok: true }
      }),
    revokeOthers: authed('full').handler(({ context }) => {
      if (context.actor.kind === 'session') context.inst.auth.revokeOtherSessions(context.actor.id)
      context.inst.audit.add(context.actor, 'session.revoke', 'Signed out every other device')
      return { ok: true }
    }),
  },
  audit: {
    list: authed('read')
      .input(
        z.object({
          before: z.number().optional(),
          limit: z.number().int().max(200).optional(),
          action: z.string().max(40).optional(),
          actorId: z.string().optional(),
          q: z.string().max(100).optional(),
        }),
      )
      .handler(({ input, context }) => context.inst.audit.list(input)),
  },
  tokens: {
    list: authed('read').handler(({ context }) => context.inst.auth.listApiTokens()),
    // A session can only make or revoke tokens with no more access than its own.
    create: authed('draft')
      .input(z.object({ name: z.string().min(1).max(80), scope: scopeSchema }))
      .handler(({ input, context }) => {
        if (!allows(context.actor.scope, input.scope))
          throw new ORPCError('FORBIDDEN', {
            message: `Making a ${SCOPE_LABEL[input.scope]} token needs a ${SCOPE_LABEL[input.scope]} session.`,
          })
        const { token, row } = context.inst.auth.createApiToken(input.name, input.scope)
        context.inst.audit.add(
          context.actor,
          'token.create',
          `Created the MCP token “${row.name}” (${SCOPE_LABEL[row.scope]})`,
          row.id,
        )
        return { token, row }
      }),
    revoke: authed('draft')
      .input(z.object({ id: z.string() }))
      .handler(({ input, context }) => {
        const t = context.inst.auth.listApiTokens().find((x) => x.id === input.id)
        if (t && !allows(context.actor.scope, t.scope))
          throw new ORPCError('FORBIDDEN', {
            message: `Revoking a ${SCOPE_LABEL[t.scope]} token needs a ${SCOPE_LABEL[t.scope]} session.`,
          })
        context.inst.auth.revokeApiToken(input.id)
        context.inst.audit.add(
          context.actor,
          'token.revoke',
          `Revoked the MCP token “${t?.name ?? input.id}”`,
          input.id,
        )
        return { ok: true }
      }),
  },
}
