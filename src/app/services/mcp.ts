import { desc, lte } from 'drizzle-orm'
import { z } from 'zod'

import { BRAND } from '../../brand'
import type { Actor } from '../../core/auth/provider'
import type { Instance } from '../../core/instance'
import { fetchPublic } from '../../core/public-fetch'
import { allows, type Scope, SCOPE_LABEL } from '../../core/scopes'
import { mcpLog } from '../schema'
import * as analytics from './analytics'
import { auditPost } from './audit'
import * as channels from './channels'
import { UserError } from './context'
import * as inbox from './inbox'
import * as media from './media'
import * as posts from './posts'

type Tool = {
  id: string
  desc: string
  scope: Scope
  input: z.ZodObject<any>
  run: (inst: Instance, args: any, actor: Actor) => unknown
}

const postInput = z.object({
  channels: z.array(z.string()).describe('Channel ids, e.g. ["x", "bluesky"]'),
  text: z.string().describe('Main post text'),
  overrides: z
    .record(z.string(), z.string())
    .optional()
    .describe('Per-channel text, keyed by channel id'),
  thread: z.array(z.string()).optional().describe('Extra posts that follow as a thread'),
  first_comment: z.string().optional(),
  media_ids: z.array(z.string()).optional(),
})

const toSave = (
  a: z.infer<typeof postInput>,
  action: posts.SaveInput['action'],
  at?: Date,
  id?: string,
): posts.SaveInput => ({
  id,
  channels: a.channels,
  text: a.text,
  overrides: a.overrides,
  thread: a.thread,
  firstComment: a.first_comment ?? null,
  media: (a.media_ids ?? []).map((id) => ({ id })),
  action,
  scheduledAt: at,
})

const slim = (p: posts.PostDTO) => ({
  id: p.id,
  status: p.status,
  text: p.text,
  channels: p.channels,
  scheduled_at: p.scheduledAt?.toISOString() ?? null,
  published_at: p.publishedAt?.toISOString() ?? null,
  fail_reason: p.failReason,
  thread: p.thread,
  media: p.media.map((m) => m.id),
})

const TOOLS: Tool[] = [
  {
    id: 'list_channels',
    desc: 'See which channels are connected',
    scope: 'read',
    input: z.object({}),
    run: (inst) =>
      channels.list(inst).map((c) => ({
        id: c.id,
        name: c.name,
        enabled: c.enabled,
        status: c.status,
        account: c.account,
        limit: c.limit,
        threads: c.threads,
      })),
  },
  {
    id: 'list_posts',
    desc: 'Read scheduled, draft and published posts',
    scope: 'read',
    input: z.object({
      status: z.array(z.enum(['draft', 'scheduled', 'published', 'failed'])).optional(),
      from: z.string().optional().describe('ISO date-time'),
      to: z.string().optional(),
      limit: z.number().int().max(200).optional(),
    }),
    run: (inst, a) =>
      posts
        .list(inst, {
          status: a.status,
          from: a.from ? new Date(a.from) : undefined,
          to: a.to ? new Date(a.to) : undefined,
          limit: a.limit ?? 50,
        })
        .map(slim),
  },
  {
    id: 'read_inbox',
    desc: 'Read comments and replies',
    scope: 'read',
    input: z.object({ unread_only: z.boolean().optional() }),
    run: (inst, a) =>
      inbox
        .threads(inst, { filter: a.unread_only ? 'unread' : 'all' })
        .threads.map((t) => ({ ...t, ...inbox.thread(inst, t.key) })),
  },
  {
    id: 'create_draft',
    desc: 'Write a draft for you to review',
    scope: 'draft',
    input: postInput,
    run: (inst, a, actor) => {
      const p = posts.save(inst, toSave(a, 'draft'), actor.name)
      auditPost(inst, actor, 'post.draft', p)
      return slim(p)
    },
  },
  {
    id: 'schedule_post',
    desc: 'Schedule a post for a date and time',
    scope: 'write',
    input: postInput.extend({
      at: z.string().optional().describe('ISO date-time; omit to use the next free queue time'),
    }),
    run: (inst, a, actor) => {
      const act = a.at ? 'schedule' : 'queue'
      const p = posts.save(inst, toSave(a, act, a.at ? new Date(a.at) : undefined), actor.name)
      auditPost(inst, actor, `post.${act}`, p)
      return slim(p)
    },
  },
  {
    id: 'publish_now',
    desc: 'Publish a post right away',
    scope: 'write',
    input: postInput,
    run: (inst, a, actor) => {
      const p = posts.save(inst, toSave(a, 'now'), actor.name)
      auditPost(inst, actor, 'post.now', p)
      return slim(p)
    },
  },
  {
    id: 'reply_to_comment',
    desc: 'Reply to a comment as you',
    scope: 'write',
    input: z.object({ thread_key: z.string(), text: z.string() }),
    run: async (inst, a, actor) => {
      const r = await inbox.reply(inst, a.thread_key, a.text)
      inst.audit.add(
        actor,
        'inbox.reply',
        `Replied to ${r.author}: “${a.text.slice(0, 60)}”`,
        a.thread_key,
      )
      return r
    },
  },
  {
    id: 'update_post',
    desc: 'Edit a draft or a scheduled post',
    scope: 'draft',
    input: postInput.partial().extend({ id: z.string() }),
    run: (inst, a, actor) => {
      const cur = posts.get(inst, a.id)
      if (cur.status !== 'draft' && !allows(actor.scope, 'write'))
        throw new UserError('Editing a scheduled post needs Write access.', 'FORBIDDEN')
      const merged = {
        channels: a.channels ?? cur.channels,
        text: a.text ?? cur.text,
        overrides:
          a.overrides ??
          Object.fromEntries(
            cur.targets
              .filter((t) => t.textOverride !== null)
              .map((t) => [t.channelId, t.textOverride!]),
          ),
        thread: a.thread ?? cur.thread,
        first_comment: a.first_comment ?? cur.firstComment ?? undefined,
        media_ids: a.media_ids ?? cur.media.map((m) => m.id),
      }
      const p = posts.save(
        inst,
        toSave(
          merged,
          cur.status === 'draft' ? 'draft' : 'schedule',
          cur.scheduledAt ?? undefined,
          a.id,
        ),
        actor.name,
      )
      auditPost(inst, actor, cur.status === 'draft' ? 'post.draft' : 'post.schedule', p)
      return slim(p)
    },
  },
  {
    id: 'delete_post',
    desc: 'Delete a post that is not published yet',
    scope: 'write',
    input: z.object({ id: z.string() }),
    run: (inst, a, actor) => {
      const p = posts.get(inst, a.id)
      if (p.status === 'published')
        throw new UserError('Published posts cannot be deleted from here.', 'CONFLICT')
      auditPost(inst, actor, 'post.delete', p)
      return posts.remove(inst, a.id)
    },
  },
  {
    id: 'list_media',
    desc: 'See files in the media library',
    scope: 'read',
    input: z.object({}),
    run: (inst) =>
      media
        .list(inst)
        .map((m) => ({ id: m.id, name: m.name, kind: m.kind, size: m.size, alt: m.alt })),
  },
  {
    id: 'upload_media',
    desc: 'Add an image or video to the library',
    scope: 'draft',
    input: z.object({
      name: z.string(),
      mime: z.string(),
      data_base64: z.string().optional(),
      url: z.string().url().optional(),
      alt: z.string().optional(),
    }),
    run: async (inst, a, actor) => {
      let bytes: Uint8Array<ArrayBuffer>
      if (a.data_base64) bytes = new Uint8Array(Buffer.from(a.data_base64, 'base64'))
      else if (a.url)
        bytes = (
          await fetchPublic(inst, a.url, media.MAX_UPLOAD).catch((e) => {
            throw new UserError(e.message)
          })
        ).bytes
      else throw new UserError('Send data_base64 or url')
      const m = await media.upload(inst, new File([bytes], a.name, { type: a.mime }), a.alt ?? '')
      inst.audit.add(actor, 'media.upload', `Uploaded ${m.name}`, m.id)
      return { id: m.id, name: m.name, kind: m.kind, size: m.size }
    },
  },
  {
    id: 'get_analytics',
    desc: 'Read impressions and engagement per post',
    scope: 'read',
    input: z.object({
      days: z.union([z.literal(7), z.literal(30), z.literal(90)]).optional(),
      channel: z.string().optional(),
    }),
    run: (inst, a) => analytics.report(inst, { days: a.days ?? 30, channel: a.channel }),
  },
]

export const mcpEnabled = (inst: Instance) => inst.settings.get('mcpEnabled', true)
const disabledTools = (inst: Instance) =>
  new Set(inst.settings.get<string[]>('mcpDisabledTools', []))

export function toolStates(inst: Instance) {
  const off = disabledTools(inst)
  return TOOLS.map((t) => ({ id: t.id, desc: t.desc, scope: t.scope, on: !off.has(t.id) }))
}

export function setTool(inst: Instance, id: string, on: boolean) {
  const off = disabledTools(inst)
  if (on) off.delete(id)
  else off.add(id)
  inst.settings.set('mcpDisabledTools', [...off])
}

function log(inst: Instance, actor: Actor | null, tool: string, ok: boolean, note: string) {
  const r = inst.db
    .insert(mcpLog)
    .values({
      tokenId: actor?.id ?? null,
      tokenName: actor?.name ?? null,
      tool,
      ok,
      note: note.slice(0, 300),
      at: inst.now(),
    })
    .returning({ id: mcpLog.id })
    .get()!
  // Keep the last 500 calls.
  inst.db
    .delete(mcpLog)
    .where(lte(mcpLog.id, r.id - 500))
    .run()
}

export const activity = (inst: Instance, limit = 20) =>
  inst.db
    .select({
      tool: mcpLog.tool,
      ok: mcpLog.ok,
      note: mcpLog.note,
      tokenName: mcpLog.tokenName,
      at: mcpLog.at,
    })
    .from(mcpLog)
    .orderBy(desc(mcpLog.id))
    .limit(limit)
    .all()

const PROTOCOL = '2025-06-18'

/** Streamable HTTP MCP endpoint (JSON responses, no server-initiated streams). */
export async function handleMcp(
  inst: Instance,
  req: Request,
  actor: Actor | null,
): Promise<Response> {
  if (req.method === 'GET')
    return new Response('Method not allowed', { status: 405, headers: { allow: 'POST' } })
  if (req.method === 'DELETE') return new Response(null, { status: 204 })
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 })
  if (!mcpEnabled(inst))
    return Response.json({ error: 'The MCP server is turned off' }, { status: 503 })
  if (!actor || actor.kind !== 'token')
    return Response.json(
      { error: 'Send an access token as Authorization: Bearer <token>' },
      { status: 401, headers: { 'www-authenticate': 'Bearer' } },
    )

  let body: any
  try {
    body = await req.json()
  } catch {
    return rpcError(null, -32700, 'Parse error')
  }
  const batch = Array.isArray(body)
  const msgs = batch ? body : [body]
  const out: unknown[] = []
  for (const m of msgs) {
    const r = await handleOne(inst, actor, m)
    if (r !== null) out.push(r)
  }
  if (!out.length) return new Response(null, { status: 202 })
  return Response.json(batch ? out : out[0], { headers: { 'mcp-protocol-version': PROTOCOL } })
}

async function handleOne(inst: Instance, actor: Actor, m: any): Promise<unknown> {
  const id = m?.id ?? null
  const reply = (result: unknown) => ({ jsonrpc: '2.0', id, result })
  const fail = (code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } })
  if (m?.id === undefined) return null // notification
  switch (m.method) {
    case 'initialize':
      return reply({
        protocolVersion: m.params?.protocolVersion ?? PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: BRAND.bin, version: BRAND.version },
        instructions: `${BRAND.name} schedules social posts. Times are ISO 8601. This token has ${actor.scope} access.`,
      })
    case 'ping':
      return reply({})
    case 'tools/list': {
      const off = disabledTools(inst)
      return reply({
        tools: TOOLS.filter((t) => !off.has(t.id) && allows(actor.scope, t.scope)).map((t) => ({
          name: t.id,
          description: `${t.desc}. Needs ${t.scope} access.`,
          inputSchema: z.toJSONSchema(t.input),
        })),
      })
    }
    case 'tools/call': {
      const name = m.params?.name
      const tool = TOOLS.find((t) => t.id === name)
      if (!tool) return fail(-32602, `Unknown tool: ${name}`)
      const text = (s: string, isError = false) =>
        reply({ content: [{ type: 'text', text: s }], isError })
      if (disabledTools(inst).has(tool.id)) {
        log(inst, actor, tool.id, false, 'Tool is turned off')
        return text(`${tool.id} is turned off in ${BRAND.name} settings.`, true)
      }
      if (!allows(actor.scope, tool.scope)) {
        log(inst, actor, tool.id, false, `Needs ${SCOPE_LABEL[tool.scope]} access`)
        return text(
          `${tool.id} needs ${SCOPE_LABEL[tool.scope]} access; this token has ${SCOPE_LABEL[actor.scope]}.`,
          true,
        )
      }
      const parsed = tool.input.safeParse(m.params?.arguments ?? {})
      if (!parsed.success) {
        log(inst, actor, tool.id, false, 'Bad arguments')
        return text(`Invalid arguments: ${parsed.error.message}`, true)
      }
      try {
        const result = await tool.run(inst, parsed.data, actor)
        log(inst, actor, tool.id, true, summarize(tool.id, parsed.data))
        return reply({
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          structuredContent: Array.isArray(result) ? { items: result } : result,
        })
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        log(inst, actor, tool.id, false, msg)
        return text(msg, true)
      }
    }
    default:
      return fail(-32601, `Method not found: ${m.method}`)
  }
}

function summarize(tool: string, a: any): string {
  if (a?.text) return `${a.channels?.join(', ') ?? ''}: ${String(a.text).slice(0, 80)}`
  if (a?.id) return `post ${a.id}`
  return 'ok'
}

const rpcError = (id: unknown, code: number, message: string) =>
  Response.json({ jsonrpc: '2.0', id, error: { code, message } }, { status: 400 })
