import { desc, lte } from 'drizzle-orm'
import { z } from 'zod'

import { BRAND } from '../../brand'
import type { Actor } from '../../core/auth/provider'
import { errMsg, isFault, serverError, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { readCapped } from '../../core/public-fetch'
import { allows, SCOPE_LABEL } from '../../core/scopes'
import { SHOWN_AT } from '../in-chat'
import { cut } from '../platforms/count'
import { mcpLog } from '../schema'
import { isoIn } from '../time'
import * as groups from './groups'
import * as inChat from './in-chat'
import { groupOf, limits, shownOf, within } from './mcp-group'
import { asked, PROMPTS } from './mcp-prompts'
import { POST_FIELDS, type Tool, TOOLS, useless, WithImage, WithView } from './mcp-tools'
import { general, notesFor, tz } from './settings'

export const mcpEnabled = (inst: Instance) => inst.settings.get('mcpEnabled', true)
const disabledTools = (inst: Instance) =>
  new Set(inst.settings.get<string[]>('mcpDisabledTools', []))

export function setEnabled(inst: Instance, actor: Actor, on: boolean) {
  // Already so (another tab, an agent asking twice): nothing changes, so nothing is logged.
  if (mcpEnabled(inst) === on) return { enabled: on }
  inst.settings.set('mcpEnabled', on)
  inst.audit.add(actor, 'mcp.enable', on ? 'Turned on the MCP server' : 'Turned off the MCP server')
  return { enabled: on }
}

export function setNotes(inst: Instance, actor: Actor, notes: string) {
  if (notesFor(inst) === notes) return { notes }
  inst.settings.set('mcpNotes', notes)
  inst.audit.add(
    actor,
    'mcp.notes',
    notes ? 'Changed the notes for AI assistants' : 'Removed the notes for AI assistants',
  )
  return { notes }
}

export function toolStates(inst: Instance) {
  const off = disabledTools(inst)
  return TOOLS.map((t) => ({
    id: t.id,
    desc: t.desc.split('. ')[0],
    scope: t.scope,
    on: !off.has(t.id),
  }))
}

/** Allows or blocks a tool. A person can switch only tools their own access may use. */
export function setTool(inst: Instance, actor: Actor, id: string, on: boolean) {
  const tool = TOOLS.find((t) => t.id === id)
  if (!tool) throw new UserError(`No MCP tool called ${id}.`, 'NOT_FOUND')
  if (!allows(actor.scope, tool.scope))
    throw new UserError(
      `${id} needs ${SCOPE_LABEL[tool.scope]} access to turn on or off.`,
      'FORBIDDEN',
    )
  const off = disabledTools(inst)
  if (off.has(id) === !on) return toolStates(inst)
  if (on) off.delete(id)
  else off.add(id)
  inst.settings.set('mcpDisabledTools', [...off])
  inst.audit.add(actor, 'mcp.tool', `${on ? 'Allowed' : 'Blocked'} the MCP tool ${id}`)
  return toolStates(inst)
}

/** Why this token may not use a tool (a note for the log and words for the agent), or null. */
function refusal(
  t: Tool,
  actor: Actor,
  off: Set<string>,
  /** The tool that does the same to one post. */
  same?: string,
): [note: string, msg: string] | null {
  const id = [t.id, same].find((x) => x && off.has(x))
  if (id) return ['Tool is turned off', `${id} is turned off in ${BRAND.name} settings.`]
  if (!allows(actor.scope, t.scope)) {
    const need = SCOPE_LABEL[t.scope]
    return [
      `Needs ${need} access`,
      `${t.id} needs ${need} access; this token has ${SCOPE_LABEL[actor.scope]}.`,
    ]
  }
  return null
}

// Built once, as they never change.
const SCHEMAS = new Map(
  TOOLS.map((t) => [
    t.id,
    z.toJSONSchema(t.input, {
      io: 'input',
      // It says only that a name is a text, and Gemini knows few such words.
      override: ({ jsonSchema }) => {
        delete jsonSchema.propertyNames
      },
    }),
  ]),
)
const takesPost = (t: Tool) => 'thread' in t.input.shape

/**
 * What tools/list shows for a tool, without the inputs in `skip`. The fields of a post are long to
 * explain, and an agent reads every word: they are explained once, in the tool `explains`.
 */
function listed(t: Tool, skip: string[], explains: Tool | undefined, app: string) {
  const schema = SCHEMAS.get(t.id)!
  const brief = explains && explains !== t && takesPost(t)
  return {
    name: t.id,
    // list_posts reads "List posts".
    title: t.id[0].toUpperCase() + t.id.slice(1).replaceAll('_', ' '),
    description: `${t.desc}. ${brief ? `${explains.id} explains the fields of a post. ` : ''}Needs ${SCOPE_LABEL[t.scope]} access.`,
    inputSchema: {
      ...schema,
      properties: Object.fromEntries(
        Object.entries(schema.properties ?? {})
          .filter(([k]) => !skip.includes(k))
          .map(([k, v]) => [
            k,
            brief && POST_FIELDS.includes(k) ? { ...(v as object), description: undefined } : v,
          ]),
      ),
    },
    ...(t.view && { _meta: inChat.shownBy(app) }),
    ...(t.files && { _meta: { 'openai/fileParams': t.files } }),
    annotations:
      t.scope === 'read'
        ? { readOnlyHint: true, openWorldHint: false }
        : {
            readOnlyHint: false,
            destructiveHint: !!t.hints?.destructive,
            idempotentHint: !!t.hints?.idempotent,
            openWorldHint: !!t.hints?.openWorld,
          },
  }
}

function log(inst: Instance, actor: Actor | null, tool: string, ok: boolean, note: string) {
  const r = inst.db
    .insert(mcpLog)
    .values({
      tokenId: actor?.id ?? null,
      tokenName: actor?.name ?? null,
      tool,
      ok,
      note: cut(note, 300),
      at: inst.now(),
    })
    .returning({ id: mcpLog.id })
    .get()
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

/**
 * Protocol versions this server speaks (tools and prompts, which work the same in each). From
 * 2026-07-28 there is no handshake: each request names its version in `_meta`, and the HTTP
 * headers repeat it. Before that, a client starts with `initialize`. Newest first.
 */
const MODERN = ['2026-07-28']
const LEGACY = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const VERSIONS = [...MODERN, ...LEGACY]
const META = 'io.modelcontextprotocol/'
const METHODS = [
  'tools/list',
  'tools/call',
  'prompts/list',
  'prompts/get',
  'resources/list',
  // There are none, but some apps (Codex) ask any server that has resources.
  'resources/templates/list',
  'resources/read',
  // Dropped in 2026-07-28 too, but Claude goes on asking, and takes a server without it for down.
  'ping',
]
const MODERN_METHODS = ['server/discover', ...METHODS]
const LEGACY_METHODS = ['initialize', ...METHODS]
/** How long a client may keep the tool list: a tool switched off drops out within a minute (and is refused at once). */
const LIST_TTL = 60_000

/** Who this is, for the app's list of what it is connected to. */
const about = (inst: Instance) => ({
  name: BRAND.bin,
  title: BRAND.name,
  version: BRAND.version,
  icons: [{ src: inst.url('icon-192.png'), mimeType: 'image/png', sizes: ['192x192'] }],
})

const goalText = (inst: Instance, actor: Actor) => {
  const { weeklyGoal: n } = general(inst)
  return n && !limits(inst)[actor.id] ? ` The person aims for ${n} posts a week.` : ''
}
const instructions = (inst: Instance, actor: Actor) =>
  `${BRAND.name} schedules social posts.${limits(inst)[actor.id] ? ' You see the channels of one group only (list_groups), and what is on them.' : ''} Times are ISO 8601. You read them in the workspace's time zone, ${tz(inst)}; one you give without Z or an offset is in it too. This token has ${actor.scope} access.${goalText(inst, actor)}${actor.scope === 'read' ? '' : ' Before you write a post, read some published ones (list_posts), to sound like the person.'}${notesFor(inst) && `\n\nWhat the person wants you to keep to when you write:\n${notesFor(inst)}`}${groups.list(inst).some((g) => g.notes) ? '\n\nHow to write differs by channel group: read it in list_channels (how_to_write_by_group) before you write a post or a reply.' : ''}`

/** Streamable HTTP MCP endpoint (JSON responses, no server-initiated streams or sessions). */
export async function handleMcp(
  inst: Instance,
  req: Request,
  actor: Actor | null,
  /** The WWW-Authenticate header for a caller without a token. */
  signIn: string,
  /** The app's page, to show a post in the chat. */
  app = '',
): Promise<Response> {
  if (req.method === 'DELETE') return new Response(null, { status: 204 })
  if (req.method !== 'POST')
    return new Response('Method not allowed', { status: 405, headers: { allow: 'POST' } })
  if (!mcpEnabled(inst))
    return Response.json({ error: 'The MCP server is turned off' }, { status: 503 })
  if (!actor || actor.kind !== 'token')
    return Response.json(
      {
        error: /^Bearer\s+\S/i.test(req.headers.get('authorization') ?? '')
          ? 'This token is wrong or was revoked. Make a new one in Settings › MCP.'
          : 'Send an access token as Authorization: Bearer <token>',
      },
      { status: 401, headers: { 'www-authenticate': signIn } },
    )
  inst.auth.touchApiToken(actor.id)

  let body: any
  try {
    const text = await readCapped(req, MAX_BODY)
    if (text === null)
      return Response.json(
        rpcErr(
          null,
          -32600,
          `Too large: at most ${MAX_BODY / 1024 / 1024} MB. Send big files by url.`,
        ),
        { status: 413 },
      )
    body = JSON.parse(text)
  } catch {
    return Response.json(rpcErr(null, -32700, 'Parse error'), { status: 400 })
  }
  // Sent without the header, a client is older than the header (2025-03-26 or before).
  const version = req.headers.get('mcp-protocol-version')
  const id = body?.id ?? null
  if (version !== null && !VERSIONS.includes(version))
    return Response.json(
      rpcErr(
        id,
        -32022,
        `Unsupported protocol version ${version}. Use one of: ${VERSIONS.join(', ')}.`,
        {
          supported: VERSIONS,
          requested: version,
        },
      ),
      { status: 400 },
    )
  const headers = version ? { 'mcp-protocol-version': version } : undefined
  const claimed = body?.params?._meta?.[`${META}protocolVersion`]
  if (claimed !== undefined && claimed !== version)
    return Response.json(
      rpcErr(
        id,
        -32020,
        `Header mismatch: MCP-Protocol-Version is ${version}, the request says ${claimed}.`,
      ),
      { status: 400, headers },
    )
  if (version && MODERN.includes(version)) {
    const r = await modern(inst, req, actor, body, app)
    return r === null
      ? new Response(null, { status: 202 })
      : Response.json(r, { status: statusOf(r), headers })
  }

  const batch = Array.isArray(body)
  if (batch && !body.length)
    return Response.json(rpcErr(null, -32600, 'Invalid request: an empty batch'), { status: 400 })
  // Each message may fetch a file by link: a batch is kept to a handful.
  if (batch && body.length > MAX_BATCH)
    return Response.json(
      rpcErr(null, -32600, `Too many messages: send at most ${MAX_BATCH} at once.`),
      { status: 400 },
    )
  const out: unknown[] = []
  for (const m of batch ? body : [body]) {
    const r = await handleOne(inst, actor, m, false, app)
    if (r !== null) out.push(r)
  }
  if (!out.length) return new Response(null, { status: 202 })
  return Response.json(batch ? out : out[0], { headers })
}

/**
 * One message in the 2026-07-28 way: one per request, with its version and the client's
 * capabilities in `_meta`, and its method (and tool or prompt) repeated in headers, which must agree.
 */
async function modern(inst: Instance, req: Request, actor: Actor, m: any, app: string) {
  if (!m || typeof m !== 'object' || Array.isArray(m))
    return rpcErr(null, -32600, 'Invalid request: send one JSON-RPC message')
  // A notification gets no reply.
  if (m.id === undefined && typeof m.method === 'string') return null
  const id = m.id ?? null
  if (id === null) return rpcErr(null, -32600, 'Invalid request: a request needs an id')
  const meta = m.params?._meta
  if (typeof meta?.[`${META}clientCapabilities`] !== 'object')
    return rpcErr(
      id,
      -32602,
      `Invalid params: _meta needs ${META}protocolVersion and ${META}clientCapabilities`,
    )
  const mismatch = (header: string, sent: string | null, want: unknown) =>
    rpcErr(
      id,
      -32020,
      `Header mismatch: ${header} is ${sent ?? 'missing'}, the request says ${JSON.stringify(want) ?? 'nothing'}.`,
    )
  const method = req.headers.get('mcp-method')
  if (method !== m.method) return mismatch('Mcp-Method', method, m.method)
  const key = { 'tools/call': 'name', 'prompts/get': 'name', 'resources/read': 'uri' }[
    m.method as string
  ]
  if (key) {
    const name = req.headers.get('mcp-name')
    if (plain(name) !== m.params?.[key]) return mismatch('Mcp-Name', name, m.params?.[key])
  }
  return handleOne(inst, actor, m, true, app)
}

/** A header value, with the =?base64?…?= form a client uses for any value not plain ASCII decoded. */
function plain(v: string | null) {
  const b64 = v?.match(/^=\?base64\?(.*)\?=$/)?.[1]
  return b64 === undefined ? v : Buffer.from(b64, 'base64').toString()
}

/** The HTTP status a 2026-07-28 client expects with an error: 404 for an unknown method. */
const statusOf = (r: any) =>
  !r.error ? 200 : r.error.code === -32601 ? 404 : r.error.code === -32603 ? 500 : 400

/** A request is read whole into memory, so it is kept small: big files come by url. */
const MAX_BODY = 20 * 1024 * 1024
const MAX_BATCH = 20

const rpcErr = (id: unknown, code: number, message: string, data?: unknown) => ({
  jsonrpc: '2.0',
  id,
  error: { code, message, ...(data !== undefined && { data }) },
})

/**
 * What an AI app sent as text is read as what it stands for: now and then one sends a list as
 * '["x"]' or a yes as 'true', and the breaks between paragraphs as a backslash and an n. Some send
 * null for each option they leave out, or one thing where a list of them goes.
 */
function readable(tool: Tool, args: unknown) {
  const read = (v: unknown) => {
    try {
      return typeof v === 'string' ? JSON.parse(v) : v
    } catch {
      return v
    }
  }
  const all = read(args)
  if (!all || typeof all !== 'object' || Array.isArray(all)) return all
  const takes = (k: string, v: unknown) => tool.input.shape[k]?.safeParse(v).success
  const meant = Object.entries(all)
    .map(([k, v]) => {
      if (takes(k, v)) return [k, v] as const
      // A plan as the list itself.
      if (k === 'plan' && v && typeof v === 'object') return [k, JSON.stringify(v)] as const
      const said = read(v)
      const one = said !== null && !takes(k, said) && takes(k, [v])
      return [k, one ? [v] : said] as const
    })
    .filter(([k, v]) => v !== null || takes(k, null))
  return JSON.parse(JSON.stringify(Object.fromEntries(meant)), (_, v) =>
    // In a plan in JSON they stand for themselves.
    typeof v === 'string' &&
    v.includes('\\n\\n') &&
    !v.includes('\n') &&
    typeof read(v) === 'string'
      ? v.replaceAll('\\n', '\n')
      : v,
  )
}

async function handleOne(
  inst: Instance,
  actor: Actor,
  m: any,
  modern: boolean,
  app: string,
): Promise<unknown> {
  if (!m || typeof m !== 'object' || Array.isArray(m))
    return rpcErr(null, -32600, 'Invalid request: send a JSON-RPC message')
  // A client's answer to the server, or a notification, gets no reply.
  if (m.method === undefined && ('result' in m || 'error' in m)) return null
  const id = m.id ?? null
  if (typeof m.method !== 'string') return rpcErr(id, -32600, 'Invalid request: no method')
  if (m.id === undefined) return null
  // From 2026-07-28 each result says it is complete, and who answered.
  const reply = (result: { _meta?: object; [k: string]: unknown }) => ({
    jsonrpc: '2.0',
    id,
    result: modern
      ? {
          resultType: 'complete',
          ...result,
          _meta: {
            ...result._meta,
            [`${META}serverInfo`]: about(inst),
          },
        }
      : result,
  })
  // The tool list depends on the token: a cache may keep it for this token only.
  const cache = modern ? { ttlMs: LIST_TTL, cacheScope: 'private' } : {}
  // 2026-07-28 dropped the handshake, and added server/discover.
  if (!(modern ? MODERN_METHODS : LEGACY_METHODS).includes(m.method))
    return rpcErr(id, -32601, `Method not found: ${m.method}`)
  switch (m.method) {
    case 'initialize':
      return reply({
        // The client's version when this server speaks it, else the newest it does.
        protocolVersion: LEGACY.includes(m.params?.protocolVersion)
          ? m.params.protocolVersion
          : LEGACY[0],
        capabilities: {
          tools: { listChanged: false },
          prompts: { listChanged: false },
          resources: { listChanged: false },
          extensions: inChat.EXTENSIONS,
        },
        serverInfo: about(inst),
        instructions: instructions(inst, actor),
      })
    case 'ping':
      return reply({})
    case 'server/discover':
      return reply({
        supportedVersions: VERSIONS,
        capabilities: { tools: {}, prompts: {}, resources: {}, extensions: inChat.EXTENSIONS },
        instructions: instructions(inst, actor),
        ...cache,
      })
    case 'tools/list': {
      const off = disabledTools(inst)
      const skip = useless(inst)
      const tools = TOOLS.filter((t) => !refusal(t, actor, off) && !skip.includes(t.id))
      const explains = tools.find(takesPost)
      return reply({
        tools: tools.map((t) => listed(t, skip, explains, app)),
        ...cache,
      })
    }
    case 'tools/call': {
      const name = m.params?.name
      const tool = TOOLS.find((t) => t.id === name)
      if (!tool) return rpcErr(id, -32602, `Unknown tool: ${name}`)
      const fail = (note: string, msg = note) => {
        log(inst, actor, tool.id, false, note)
        return reply({ content: [{ type: 'text', text: msg }], isError: true })
      }
      const parsed = tool.input.safeParse(readable(tool, m.params?.arguments ?? {}))
      const same = parsed.success ? tool.same?.(parsed.data) : undefined
      // Checked again for each call (an earlier one in the batch may have taken a while), and by
      // a slow tool before it changes anything.
      const blocked = (): [note: string, msg: string] | null =>
        !mcpEnabled(inst)
          ? ['MCP turned off', 'The MCP server was turned off.']
          : !inst.auth.active(actor)
            ? ['Token revoked', 'This token was revoked. Make a new one in Settings › MCP.']
            : refusal(tool, actor, disabledTools(inst), same)
      const no = blocked()
      if (no) return fail(...no)
      if (!parsed.success)
        return fail(
          'Bad arguments',
          // One plain line per problem, not zod's JSON: "limit: Too small: expected number to be >=1".
          `Invalid arguments. ${parsed.error.issues.map((i) => `${i.path.join('.') || 'arguments'}: ${i.message}${i.code === 'unrecognized_keys' && !i.path.length ? `. It takes ${Object.keys(tool.input.shape).join(', ')}` : ''}`).join('; ')}`.replace(
            /\s+/g,
            ' ',
          ),
        )
      try {
        const only = groupOf(inst, actor)
        const args = only ? within(inst, only, tool, parsed.data) : parsed.data
        const all = await tool.run(inst, args, actor, () => blocked()?.[1])
        const answer = only ? shownOf(only, tool, all) : all
        log(inst, actor, tool.id, true, summarize(parsed.data))
        const image = answer instanceof WithImage ? answer : null
        // Times on the person's own clock: an agent that has to work them out tells a wrong hour.
        const zone = tz(inst)
        const shown = answer instanceof WithView ? answer : null
        const text = JSON.stringify((image ?? shown)?.about ?? answer, function (key, value) {
          return this[key] instanceof Date ? isoIn(this[key], zone) : value
        })
        const result = JSON.parse(text)
        return reply({
          content: [
            { type: 'text', text },
            ...(image
              ? [
                  {
                    type: 'image',
                    data: Buffer.from(image.bytes).toString('base64'),
                    mimeType: image.mime,
                  },
                ]
              : []),
          ],
          structuredContent: Array.isArray(result)
            ? { items: result }
            : { ...result, ...(shown?.toPage && { [SHOWN_AT]: shown.view }) },
          ...(shown && { _meta: { ...inChat.shownBy(app), [SHOWN_AT]: shown.view } }),
        })
      } catch (e) {
        // A fault of ours (a TypeError, a RangeError) is logged; the agent is told plainly.
        if (e instanceof UserError || !isFault(e)) return fail(errMsg(e))
        inst.log.error(`MCP ${tool.id} failed`, e)
        return fail(serverError(e))
      }
    }
    case 'resources/list':
      return reply({
        resources: [inChat.listed(app)],
        ...cache,
      })
    case 'resources/templates/list':
      return reply({ resourceTemplates: [], ...cache })
    case 'resources/read':
      return inChat.isPage(m.params?.uri)
        ? reply({ contents: [inChat.page(inst, app, m.params.uri)], ...cache })
        : rpcErr(id, -32602, `Unknown resource: ${m.params?.uri}`)
    case 'prompts/list':
      return reply({
        prompts: PROMPTS.filter((p) => allows(actor.scope, p.scope)).map((p) => ({
          name: p.id,
          title: p.title,
          description: p.desc,
          ...(p.arg && {
            arguments: [{ name: p.arg.name, description: p.arg.desc, required: !!p.arg.required }],
          }),
        })),
        ...cache,
      })
    case 'prompts/get': {
      const p = PROMPTS.find((x) => x.id === m.params?.name && allows(actor.scope, x.scope))
      if (!p) return rpcErr(id, -32602, `Unknown prompt: ${m.params?.name}`)
      const added = p.arg && m.params.arguments?.[p.arg.name]
      if (p.arg?.required && !String(added ?? '').trim())
        return rpcErr(id, -32602, `Missing argument: ${p.arg.name}`)
      const text = asked(p, String(added ?? ''))
      return reply({
        description: p.desc,
        messages: [{ role: 'user', content: { type: 'text', text } }],
      })
    }
    default:
      return rpcErr(id, -32601, `Method not found: ${m.method}`)
  }
}

function summarize(a: any): string {
  if (a?.text) return `${a.channels ? `${a.channels.join(', ')}: ` : ''}${cut(String(a.text), 80)}`
  if (a?.id) return `post ${a.id}`
  return 'ok'
}
