import { statSync } from 'node:fs'
import { join } from 'node:path'

import { z } from 'zod'

import { BRAND } from '../brand'
import * as backup from '../core/backup'
import { dirSize } from '../core/files'
import { authed, ORPCError } from '../core/rpc'
import { allows, SCOPE_LABEL, SCOPES } from '../core/scopes'
import { POST_STATUSES } from './schema'
import * as analytics from './services/analytics'
import { auditPost, channelName } from './services/audit'
import * as channels from './services/channels'
import { UserError } from './services/context'
import * as inbox from './services/inbox'
import * as mcp from './services/mcp'
import * as media from './services/media'
import * as posts from './services/posts'
import * as push from './services/push'
import * as settings from './services/settings'
import { isDate } from './time'

/** Like `authed`, plus turns UserError into a typed oRPC error with the same message. */
const can = (scope: (typeof SCOPES)[number]) =>
  authed(scope).use(async ({ next }) => {
    try {
      return await next()
    } catch (e) {
      if (e instanceof UserError) throw new ORPCError(e.code, { message: e.message })
      throw e
    }
  })

const read = can('read')
const draft = can('draft')
const write = can('write')
const full = can('full')

const saveInput = z.object({
  id: z.string().optional(),
  channels: z.array(z.string()).max(20),
  text: z.string().max(70000),
  overrides: z.record(z.string(), z.string().nullable()).optional(),
  thread: z.array(z.string().max(10000)).max(25).optional(),
  firstComment: z.string().max(10000).nullable().optional(),
  media: z
    .array(z.object({ id: z.string(), alt: z.string().max(1500).nullable().optional() }))
    .max(10)
    .optional(),
  action: z.enum(['draft', 'schedule', 'now', 'queue']),
  scheduledAt: z.date().nullable().optional(),
})

function fileSize(p: string) {
  try {
    return statSync(p).size
  } catch {
    return 0
  }
}

export const appRouter = {
  state: read.handler(({ context: { inst, actor } }) => {
    const c = posts.counts(inst)
    return {
      product: BRAND.name,
      version: BRAND.version,
      actor,
      baseUrl: inst.baseUrl.toString(),
      urlSource: inst.urlSource,
      dataDir: inst.dataDir,
      general: settings.general(inst),
      setupDone: settings.setupDone(inst),
      queuePaused: settings.queuePaused(inst),
      counts: c,
      unread: inbox.unreadCount(inst),
      // Backups set up and the last try failed: when the last good one was (null if none yet).
      backupFailing:
        backup.storage(inst) && backup.status(inst).error
          ? { lastAt: backup.status(inst).last?.at ?? null }
          : null,
      channels: channels.list(inst).map((ch) => ({
        id: ch.id,
        name: ch.name,
        short: ch.short,
        enabled: ch.enabled,
        status: ch.status,
        limit: ch.limit,
        threads: ch.threads,
        firstComment: ch.firstComment,
        media: ch.media,
        account: ch.account,
        postingTimes: ch.postingTimes,
      })),
    }
  }),

  settings: {
    saveGeneral: full
      .input(
        z.object({
          workspaceName: z.string().max(80).optional(),
          timezone: z.string().optional(),
          defaultTime: z.string().optional(),
        }),
      )
      .handler(({ input, context }) => {
        const r = settings.saveGeneral(context.inst, input)
        context.inst.audit.add(
          context.actor,
          'settings.general',
          `Changed general settings (${Object.keys(input).join(', ')})`,
        )
        return r
      }),
    savePublicUrl: full
      .input(z.object({ url: z.string().max(500) }))
      .handler(({ input, context }) => {
        let u: URL
        try {
          u = context.inst.setPublicUrl(input.url)
        } catch (e) {
          throw new UserError((e as Error).message)
        }
        context.inst.audit.add(context.actor, 'settings.url', `Changed the public URL to ${u}`)
        return { baseUrl: u.toString() }
      }),
    finishSetup: full.handler(({ context }) => {
      context.inst.settings.set('setupDone', true)
      context.inst.audit.add(context.actor, 'settings.setup', 'Finished setup')
      return { ok: true }
    }),
    setQueuePaused: full.input(z.object({ paused: z.boolean() })).handler(({ input, context }) => {
      settings.setQueuePaused(context.inst, input.paused)
      context.inst.audit.add(
        context.actor,
        'queue.pause',
        input.paused ? 'Paused the queue' : 'Resumed the queue',
      )
      return { paused: input.paused }
    }),
  },

  channels: {
    list: read.handler(({ context }) => channels.list(context.inst)),
    setEnabled: full
      .input(z.object({ id: z.string(), enabled: z.boolean() }))
      .handler(({ input, context }) => {
        context.inst.audit.add(
          context.actor,
          'channel.enable',
          `${input.enabled ? 'Turned on' : 'Turned off'} ${channelName(input.id)}`,
          input.id,
        )
        return channels.setEnabled(context.inst, input.id, input.enabled)
      }),
    saveKeys: full
      .input(z.object({ id: z.string(), keys: z.record(z.string(), z.string().max(4000)) }))
      .handler(({ input, context }) => {
        const fields = Object.entries(input.keys)
          .filter(([, v]) => v !== '')
          .map(([k]) => k)
        if (fields.length)
          context.inst.audit.add(
            context.actor,
            'channel.keys',
            `Replaced ${channelName(input.id)} keys: ${fields.join(', ')}`,
            input.id,
          )
        return channels.saveKeys(context.inst, input.id, input.keys)
      }),
    test: full.input(z.object({ id: z.string() })).handler(async ({ input, context }) => {
      const r = await channels.test(context.inst, input.id)
      context.inst.audit.add(
        context.actor,
        'channel.test',
        r.ok
          ? `Tested ${channelName(input.id)}: connected as ${r.account.name}`
          : `Tested ${channelName(input.id)}: failed`,
        input.id,
      )
      return r
    }),
    connect: full
      .input(z.object({ id: z.string() }))
      .handler(({ input, context }) => ({ url: channels.startOAuth(context.inst, input.id) })),
    setFeature: full
      .input(z.object({ id: z.string(), feature: z.enum(['inbox', 'analytics']), on: z.boolean() }))
      .handler(({ input, context }) => {
        const ch = channels.setFeature(context.inst, input.id, input.feature, input.on)
        context.inst.audit.add(
          context.actor,
          'channel.feature',
          `${input.on ? 'Turned on' : 'Turned off'} ${input.feature === 'inbox' ? 'the inbox' : 'analytics'} for ${channelName(input.id)}`,
          input.id,
        )
        return ch
      }),
    choose: full
      .input(z.object({ id: z.string(), accountId: z.string() }))
      .handler(async ({ input, context }) => {
        const ch = await channels.choose(context.inst, input.id, input.accountId)
        context.inst.audit.add(
          context.actor,
          'channel.choose',
          `Set ${channelName(input.id)} to post as ${ch.account?.name}`,
          input.id,
        )
        return ch
      }),
    disconnect: full.input(z.object({ id: z.string() })).handler(({ input, context }) => {
      context.inst.audit.add(
        context.actor,
        'channel.disconnect',
        `Disconnected ${channelName(input.id)}`,
        input.id,
      )
      return channels.disconnect(context.inst, input.id)
    }),
    setInboxEvery: full
      .input(z.object({ id: z.string(), minutes: z.number().int() }))
      .handler(({ input, context }) => {
        const ch = channels.setInboxEvery(context.inst, input.id, input.minutes)
        context.inst.audit.add(
          context.actor,
          'channel.inbox',
          input.minutes
            ? `Set ${channelName(input.id)} to check for replies every ${input.minutes >= 60 ? `${input.minutes / 60} h` : `${input.minutes} min`}`
            : `Turned off reply checks for ${channelName(input.id)}`,
          input.id,
        )
        return ch
      }),
    setPostingTimes: full
      .input(z.object({ id: z.string(), times: z.array(z.string()).max(48) }))
      .handler(({ input, context }) => {
        const t = channels.setPostingTimes(context.inst, input.id, input.times)
        context.inst.audit.add(
          context.actor,
          'channel.times',
          `Set ${channelName(input.id)} posting times to ${t.join(', ') || 'none'}`,
          input.id,
        )
        return t
      }),
  },

  posts: {
    list: read
      .input(
        z.object({
          from: z.date().optional(),
          to: z.date().optional(),
          status: z.array(z.enum(POST_STATUSES)).optional(),
        }),
      )
      .handler(({ input, context }) => posts.list(context.inst, input)),
    get: read
      .input(z.object({ id: z.string() }))
      .handler(({ input, context }) => posts.get(context.inst, input.id)),
    save: draft.input(saveInput).handler(({ input, context }) => {
      if (input.action !== 'draft' && !allows(context.actor.scope, 'write'))
        throw new ORPCError('FORBIDDEN', { message: 'This session can save drafts only.' })
      if (
        input.id &&
        !allows(context.actor.scope, 'write') &&
        posts.get(context.inst, input.id).status !== 'draft'
      )
        throw new ORPCError('FORBIDDEN', { message: 'This session can only change drafts.' })
      const p = posts.save(context.inst, input, context.actor.name)
      auditPost(context.inst, context.actor, `post.${input.action}`, p)
      return p
    }),
    remove: draft.input(z.object({ id: z.string() })).handler(({ input, context }) => {
      if (
        !allows(context.actor.scope, 'write') &&
        posts.get(context.inst, input.id).status !== 'draft'
      )
        throw new ORPCError('FORBIDDEN', { message: 'This session can only delete drafts.' })
      auditPost(context.inst, context.actor, 'post.delete', posts.get(context.inst, input.id))
      return posts.remove(context.inst, input.id)
    }),
    move: draft.input(z.object({ id: z.string(), at: z.date() })).handler(({ input, context }) => {
      if (
        !allows(context.actor.scope, 'write') &&
        posts.get(context.inst, input.id).status !== 'draft'
      )
        throw new ORPCError('FORBIDDEN', { message: 'This session can only move drafts.' })
      const p = posts.move(context.inst, input.id, input.at)
      auditPost(context.inst, context.actor, 'post.move', p)
      return p
    }),
    retry: write.input(z.object({ id: z.string() })).handler(({ input, context }) => {
      const p = posts.retry(context.inst, input.id)
      auditPost(context.inst, context.actor, 'post.retry', p)
      return p
    }),
    nextSlot: read
      .input(z.object({ channels: z.array(z.string()), exceptPost: z.string().optional() }))
      .handler(({ input, context }) => {
        try {
          return {
            at: posts.nextSlot(context.inst, input.channels, context.inst.now(), input.exceptPost),
          }
        } catch {
          return { at: null }
        }
      }),
    openTimes: read
      .input(z.object({ date: z.string().refine(isDate, 'Use a date like 2026-11-26') }))
      .handler(({ input, context }) =>
        posts.openTimes(
          context.inst,
          input.date,
          channels
            .list(context.inst)
            .filter((c) => c.enabled)
            .map((c) => c.id),
        ),
      ),
    check: read
      .input(saveInput)
      .handler(({ input, context }) => ({ problems: posts.problems(context.inst, input) })),
  },

  media: {
    list: read.handler(({ context }) => ({
      items: media.list(context.inst),
      bytes: context.inst.files.size(),
    })),
    setAlt: draft
      .input(z.object({ id: z.string(), alt: z.string().max(1500) }))
      .handler(({ input, context }) => media.setAlt(context.inst, input.id, input.alt)),
    remove: write.input(z.object({ id: z.string() })).handler(({ input, context }) => {
      const m = media.get(context.inst, input.id)
      context.inst.audit.add(context.actor, 'media.delete', `Deleted the file ${m.name}`, m.id)
      return media.remove(context.inst, input.id)
    }),
  },

  inbox: {
    threads: read
      .input(
        z.object({
          filter: z.enum(['all', 'unread', 'done']).optional(),
          channel: z.string().optional(),
        }),
      )
      .handler(({ input, context }) => inbox.threads(context.inst, input)),
    thread: read.input(z.object({ key: z.string() })).handler(({ input, context }) => {
      if (allows(context.actor.scope, 'draft')) inbox.markRead(context.inst, input.key)
      return inbox.thread(context.inst, input.key)
    }),
    setDone: draft
      .input(z.object({ key: z.string(), done: z.boolean() }))
      .handler(({ input, context }) => {
        inbox.setDone(context.inst, input.key, input.done)
        return { ok: true }
      }),
    reply: write
      .input(z.object({ key: z.string(), text: z.string().max(10000) }))
      .handler(async ({ input, context }) => {
        const r = await inbox.reply(context.inst, input.key, input.text)
        context.inst.audit.add(
          context.actor,
          'inbox.reply',
          `Replied to ${r.author} on ${channelName(r.channelId)}: “${input.text.slice(0, 60)}”`,
          input.key,
        )
        return r
      }),
    sync: draft.handler(async ({ context }) => ({ added: await inbox.sync(context.inst) })),
  },

  analytics: {
    report: read
      .input(
        z.object({
          days: z.union([z.literal(7), z.literal(30), z.literal(90)]),
          channel: z.string().optional(),
        }),
      )
      .handler(({ input, context }) => analytics.report(context.inst, input)),
    sync: draft.handler(async ({ context }) => {
      await analytics.syncMetrics(context.inst)
      return { ok: true }
    }),
  },

  mcp: {
    state: read.handler(({ context }) => ({
      enabled: mcp.mcpEnabled(context.inst),
      url: context.inst.url('mcp'),
      tools: mcp.toolStates(context.inst),
      activity: mcp.activity(context.inst),
    })),
    setEnabled: full.input(z.object({ enabled: z.boolean() })).handler(({ input, context }) => {
      context.inst.settings.set('mcpEnabled', input.enabled)
      context.inst.audit.add(
        context.actor,
        'mcp.enable',
        input.enabled ? 'Turned on the MCP server' : 'Turned off the MCP server',
      )
      return { enabled: input.enabled }
    }),
    // A session can switch only tools its own scope may use.
    setTool: draft
      .input(z.object({ id: z.string(), on: z.boolean() }))
      .handler(({ input, context }) => {
        const tool = mcp.toolStates(context.inst).find((t) => t.id === input.id)
        if (!tool) throw new UserError(`No MCP tool called ${input.id}.`, 'NOT_FOUND')
        if (!allows(context.actor.scope, tool.scope))
          throw new UserError(
            `${input.id} needs ${SCOPE_LABEL[tool.scope]} access to turn on or off.`,
            'FORBIDDEN',
          )
        mcp.setTool(context.inst, input.id, input.on)
        context.inst.audit.add(
          context.actor,
          'mcp.tool',
          `${input.on ? 'Allowed' : 'Blocked'} the MCP tool ${input.id}`,
        )
        return mcp.toolStates(context.inst)
      }),
  },

  backup: {
    state: read.handler(async ({ context: { inst } }) => {
      const st = backup.describeStorage(inst)
      const list = st.storage
        ? await backup.listRemote(inst).then(
            (backups) => ({ backups, listError: null }),
            (e: Error) => ({ backups: [], listError: e.message }),
          )
        : { backups: [], listError: null }
      return {
        dataDir: inst.dataDir,
        parts: [
          {
            path: BRAND.dbFile,
            what: 'Posts, channels, sessions, settings and the job queue',
            size:
              fileSize(join(inst.dataDir, BRAND.dbFile)) +
              fileSize(join(inst.dataDir, BRAND.dbFile + '-wal')),
          },
          { path: 'media/', what: 'Uploaded images and videos', size: inst.files.size() },
          {
            path: 'backups/',
            what: 'Copy of the database made before the last upgrade',
            size: dirSize(join(inst.dataDir, 'backups')),
          },
          { path: 'logs/', what: 'Server logs', size: dirSize(join(inst.dataDir, 'logs')) },
        ],
        ...st,
        schedule: backup.schedule(inst),
        ...backup.status(inst),
        ...list,
      }
    }),
    saveStorage: full
      .input(
        z.object({
          endpoint: z.string().max(500),
          bucket: z.string().max(255),
          region: z.string().max(64),
          prefix: z.string().max(500),
          accessKeyId: z.string().max(255),
          secretAccessKey: z.string().max(500).optional(),
          password: z.string().max(500).optional(),
          clearPassword: z.boolean().optional(),
        }),
      )
      .handler(async ({ input, context }) => {
        const had = !!backup.describeStorage(context.inst).passwordUpdatedAt
        const st = await backup.saveStorage(context.inst, input).catch((e: Error) => {
          throw new UserError(e.message)
        })
        context.inst.audit.add(
          context.actor,
          'backup.storage',
          `Saved the backup storage: ${st.bucket} at ${st.endpoint}`,
        )
        if (input.password)
          context.inst.audit.add(
            context.actor,
            'backup.storage',
            had ? 'Changed the backup password' : 'Set a backup password',
          )
        else if (had && input.clearPassword)
          context.inst.audit.add(
            context.actor,
            'backup.storage',
            'Removed the backup password. New backups are not encrypted.',
          )
        return backup.describeStorage(context.inst)
      }),
    test: full.handler(async ({ context }) => {
      await backup.testStorage(context.inst).catch((e: Error) => {
        throw new UserError(e.message)
      })
      return { ok: true }
    }),
    removeStorage: full.handler(({ context }) => {
      backup.removeStorage(context.inst)
      context.inst.audit.add(
        context.actor,
        'backup.storage',
        'Removed the backup storage. Backups already in it are left there.',
      )
      return { ok: true }
    }),
    saveSchedule: full
      .input(
        z.object({
          every: z.union([
            z.literal(0),
            z.literal(6),
            z.literal(12),
            z.literal(24),
            z.literal(168),
          ]),
          keep: z.number().int().min(1).max(365),
        }),
      )
      .handler(({ input, context }) => {
        backup.saveSchedule(context.inst, input)
        const every = {
          0: 'only when someone clicks Back up now',
          6: 'every 6 hours',
          12: 'every 12 hours',
          24: 'every day',
          168: 'every week',
        }[input.every]
        context.inst.audit.add(
          context.actor,
          'backup.schedule',
          `Set backups to run ${every}, keeping the last ${input.keep}`,
        )
        return input
      }),
    now: full.handler(async ({ context }) => {
      const b = await backup.backUp(context.inst).catch((e: Error) => {
        throw new UserError(e.message)
      })
      context.inst.audit.add(context.actor, 'backup.create', `Backed up to S3: ${b.name}`)
      return b
    }),
    // Restore from Settings: checked now, put in place when the server starts again (see stageRestore).
    restore: full.input(z.object({ name: z.string() })).handler(async ({ input, context }) => {
      const { inst, actor } = context
      if (!inst.restart) throw new UserError('This server can’t restart itself. Use the command.')
      await backup
        .stageRestore(inst, input.name, inst.migrationIds, actor?.name ?? 'Someone')
        .catch((e: Error) => {
          throw new UserError(e.message)
        })
      inst.audit.add(actor, 'backup.restore', `Started restoring ${input.name}. Wingpost restarts.`)
      setTimeout(() => inst.restart?.(), 500)
      return { ok: true }
    }),
  },

  push: {
    publicKey: read.handler(({ context }) => ({ key: push.publicKey(context.inst) })),
    subscribe: read
      .input(
        z.object({
          endpoint: z.string().url(),
          keys: z.object({ p256dh: z.string(), auth: z.string() }),
        }),
      )
      .handler(({ input, context }) => {
        push.subscribe(
          context.inst,
          input,
          context.actor.kind === 'session' ? context.actor.id : undefined,
        )
        return { ok: true }
      }),
    unsubscribe: read.input(z.object({ endpoint: z.string() })).handler(({ input, context }) => {
      push.unsubscribe(context.inst, input.endpoint)
      return { ok: true }
    }),
    test: read.handler(async ({ context }) => {
      await push.notify(context.inst, { title: BRAND.name, body: 'Notifications are on.' })
      return { ok: true }
    }),
  },
}
