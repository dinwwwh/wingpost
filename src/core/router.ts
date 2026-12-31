import { z } from 'zod'

import { BRAND } from '../brand'
import { sessionActor, sessionCookie } from './auth/provider'
import { authed, ORPCError, pub } from './rpc'
import { allows, SCOPE_LABEL, SCOPES } from './scopes'
import { clean } from './words'

/** "1 MCP token", "2 MCP tokens". */
const tokens = (n: number) => `${n} MCP token${n === 1 ? '' : 's'}`

const scopeSchema = z.enum(SCOPES)

/** Core procedures: sign-in, sessions, API tokens. */
export const coreRouter = {
  auth: {
    me: pub.handler(({ context }) => ({
      signedIn: !!context.actor,
      actor: context.actor,
      baseUrl: context.baseUrl.toString(),
      version: BRAND.version,
    })),
    redeem: pub
      .input(z.object({ code: z.string().min(4).max(20) }))
      .handler(({ input, context }) => {
        const { inst, req, resHeaders } = context
        if (inst.auth.tooManyAttempts(context.client))
          throw new ORPCError('TOO_MANY_REQUESTS', {
            message: 'Too many wrong codes. Wait a minute and ask the server for a new one.',
          })
        const r = inst.auth.redeemCode(
          input.code,
          context.client,
          req.headers.get('user-agent') ?? undefined,
        )
        if (inst.auth.guessed) {
          inst.auth.guessed = false
          inst.log.warn('auth', 'Hundreds of wrong sign-in codes: every unused code was ended')
          inst.audit.add(
            null,
            'session.reset',
            'Ended every unused sign-in code after hundreds of wrong ones. Make a new code to sign in.',
          )
        }
        if (!r)
          throw new ORPCError('BAD_REQUEST', {
            message: 'That code is wrong or has expired. Get a new one and try again.',
          })
        // A sign-in replaces this browser's session: the old one would stay signed in, unseen.
        if (context.actor?.kind === 'session') {
          // Its agents stay this browser's: revoking it later ends them too.
          inst.auth.moveTokens(context.actor.id, r.session.id)
          inst.auth.revokeSession(context.actor.id)
          inst.audit.add(context.actor, 'session.signout', 'Signed out')
        }
        inst.audit.add(
          sessionActor(r.session),
          'session.signin',
          `Signed in with ${SCOPE_LABEL[r.session.scope]} access`,
        )
        resHeaders.append('set-cookie', sessionCookie(context.baseUrl, context.req, r.token))
        return { scope: r.session.scope, name: r.session.name }
      }),
    signOut: authed('read').handler(({ context }) => {
      context.inst.auth.revokeSession(context.actor.id)
      context.inst.audit.add(context.actor, 'session.signout', 'Signed out')
      context.resHeaders.append('set-cookie', sessionCookie(context.baseUrl, context.req, ''))
      return { ok: true }
    }),
  },
  access: {
    sessions: authed('read').handler(({ context }) =>
      context.inst.auth.listSessions().map((s) => ({
        id: s.id,
        name: s.name,
        scope: s.scope,
        createdAt: s.createdAt,
        lastSeenAt: s.lastSeenAt,
        current: context.actor.id === s.id,
      })),
    ),
    /** A sign-in code for another device, as the server's own command makes. Shown this once. */
    newCode: authed('full')
      .input(z.object({ scope: scopeSchema }))
      .handler(({ input, context }) => {
        const made = context.inst.auth.createCode(input.scope)
        context.inst.audit.add(
          context.actor,
          'session.code',
          `Made a sign-in code with ${SCOPE_LABEL[input.scope]} access`,
        )
        return made
      }),
    revoke: authed('full')
      .input(z.object({ id: z.string() }))
      .handler(({ input, context }) => {
        const s = context.inst.auth.session(input.id)
        if (!s) throw new ORPCError('NOT_FOUND', { message: 'Session not found' })
        const n = context.inst.auth.revokeSessions({ id: input.id }).tokens
        context.inst.audit.add(
          context.actor,
          'session.revoke',
          `Revoked the session “${s.name}”${n ? ` and the ${tokens(n)} it made` : ''}`,
          input.id,
        )
        return { ok: true, tokens: n }
      }),
    revokeOthers: authed('full').handler(({ context }) => {
      const { sessions, tokens: n } = context.inst.auth.revokeSessions({
        keepId: context.actor.id,
      })
      // Nothing was signed in elsewhere: there is nothing to log.
      if (sessions || n)
        context.inst.audit.add(
          context.actor,
          'session.revoke',
          `Signed out every other device${n ? ` and ended the ${tokens(n)} they made` : ''}`,
        )
      return { ok: true, sessions, tokens: n }
    }),
  },
  audit: {
    list: authed('read')
      .input(
        z.object({
          before: z.number().optional(),
          limit: z.number().int().min(1).max(200).optional(),
          action: z.string().max(40).optional(),
          q: z.string().max(100).optional(),
        }),
      )
      .handler(({ input, context }) => context.inst.audit.list(input)),
  },
  tokens: {
    list: authed('read').handler(({ context }) => context.inst.auth.listApiTokens()),
    // A session can only make or revoke tokens with no more access than its own.
    create: authed('draft')
      .input(
        z.object({
          name: z.string().transform(clean).pipe(z.string().min(1).max(80)),
          scope: scopeSchema,
        }),
      )
      .handler(({ input, context }) => {
        if (!allows(context.actor.scope, input.scope))
          throw new ORPCError('FORBIDDEN', {
            message: `Making a ${SCOPE_LABEL[input.scope]} token needs a ${SCOPE_LABEL[input.scope]} session.`,
          })
        const made = context.inst.auth.createApiToken(input.name, input.scope, context.actor.id)
        if (!made) throw new ORPCError('UNAUTHORIZED', { message: 'This device was signed out.' })
        const { token, row } = made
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
        if (!t) throw new ORPCError('NOT_FOUND', { message: 'Token not found' })
        if (!allows(context.actor.scope, t.scope))
          throw new ORPCError('FORBIDDEN', {
            message: `Revoking a ${SCOPE_LABEL[t.scope]} token needs a ${SCOPE_LABEL[t.scope]} session.`,
          })
        context.inst.auth.revokeApiToken(input.id)
        context.inst.audit.add(
          context.actor,
          'token.revoke',
          `Revoked the MCP token “${t.name}”`,
          input.id,
        )
        return { ok: true }
      }),
  },
}
