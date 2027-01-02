import { join } from 'node:path'

import { z } from 'zod'

import { BRAND } from '../brand'
import { sessionCookie, sessionToken } from '../core/auth/provider'
import * as backup from '../core/backup'
import { errMsg, UserError } from '../core/errors'
import { dirSize } from '../core/files'
import { longWork } from '../core/long'
import { stageRestore } from '../core/restore'
import { coreRouter } from '../core/router'
import { authed, pub } from '../core/rpc'
import { freeOn } from '../core/running'
import { allows, SCOPES } from '../core/scopes'
import { BOOT } from '../core/server'
import { lastTried } from '../core/tried'
import { andList, clean, oneLine, shown } from '../core/words'
import { fromHtml } from './from-html'
import { HEARS } from './hears'
import { preview } from './platforms/article'
import { MAX_ALT } from './platforms/count'
import { reachable } from './platforms/meta'
import { type Feature, FEATURES } from './platforms/types'
import { POST_STATUSES } from './schema'
import * as analytics from './services/analytics'
import { asked } from './services/ask'
import * as askForFiles from './services/ask-for-files'
import { orFile, snip } from './services/audit'
import * as byHand from './services/by-hand'
import * as calendarLink from './services/calendar-link'
import * as channels from './services/channels'
import { from, setLogo } from './services/client-brand'
import { comment } from './services/comment'
import * as compare from './services/compare'
import * as dayNotes from './services/day-notes'
import { draftedBy } from './services/drafted'
import * as feeds from './services/feeds'
import * as followedFolders from './services/followed-folders'
import * as followedSheets from './services/followed-sheets'
import { fromBuffer } from './services/from-buffer'
import { fromDoc } from './services/from-doc'
import { fromSheet } from './services/from-sheet'
import { goal } from './services/goal'
import * as groups from './services/groups'
import * as hashtags from './services/hashtags'
import * as hideComments from './services/hide-comments'
import * as inbox from './services/inbox'
import { joined } from './services/joined'
import * as labels from './services/labels'
import { cancelLikedComment } from './services/liked-comment'
import { linksInput, linksState, saveLinks, setBioLink } from './services/links-page'
import { lookAhead } from './services/look-ahead'
import * as many from './services/many-posts'
import * as mcp from './services/mcp'
import * as mcpGroup from './services/mcp-group'
import * as signIn from './services/mcp-sign-in'
import * as media from './services/media'
import * as mentions from './services/mentions'
import * as music from './services/music'
import * as older from './services/older-articles'
import * as otherCalendars from './services/other-calendars'
import * as outside from './services/outside'
import * as people from './services/people'
import * as postList from './services/post-list'
import { problems, toCopy, toLeaveOut } from './services/post-problems'
import * as rules from './services/post-rules'
import * as posts from './services/posts'
import * as hook from './services/problem-hook'
import { profile } from './services/profile'
import { markPublished } from './services/publisher'
import * as push from './services/push'
import { reach } from './services/reach'
import { cancelRemove } from './services/remove-later'
import { cancelRepost } from './services/repost'
import { reword, rewordInput } from './services/reword'
import * as settings from './services/settings'
import * as share from './services/share'
import * as shareReport from './services/share-report'
import * as signInLink from './services/sign-in-link'
import * as slots from './services/slots'
import * as texts from './services/texts'
import { unreadCount, waiting } from './services/to-do'
import * as updates from './services/updates'
import { votes } from './services/votes'
import * as watchWords from './services/watch-words'
import { setWordAnswer } from './services/word-answer'
import { LANGUAGES } from './subtitles'
import { isDate, slotText, WEEK_STARTS, zoneName } from './time'

const read = authed('read')
const draft = authed('draft')
const write = authed('write')
const full = authed('full')

/** Settings › Backup storage as changed; a field left out or an empty secret keeps the saved one. */
const storageInput = z.object({
  endpoint: z.string().max(500).optional(),
  bucket: z.string().max(255).optional(),
  region: z.string().max(64).optional(),
  prefix: z.string().max(500).optional(),
  accessKeyId: z.string().max(255).optional(),
  secretAccessKey: z.string().max(500).optional(),
  password: z.string().max(500).optional(),
})

const postIds = z.array(z.string()).min(1).max(10_000)

const oldTimes = z.array(z.object({ channel: z.string(), time: z.string() })).max(1000)

const linkQuery = z.record(z.string(), z.string())

const aLink = z
  .string()
  .overwrite(shown)
  .trim()
  .max(4000)
  .refine((u) => URL.canParse(u), 'This is not a link.')

const appRouter = {
  /** What time it is on the server, which publishes by it. */
  clock: read.handler(({ context: { inst } }) => ({ now: +inst.now() })),
  state: read.handler(({ context: { inst, actor } }) => {
    const c = postList.counts(inst)
    const failing = allows(actor.scope, 'full') ? backup.status(inst) : null
    return {
      version: BRAND.version,
      boot: BOOT,
      actor,
      baseUrl: inst.baseUrl.toString(),
      /** Others can open a link to here, not only devices on the same network. */
      isPublic: reachable(inst.baseUrl),
      urlSource: inst.urlSource,
      dataDir: inst.dataDir,
      general: settings.general(inst),
      setupDone: settings.setupDone(inst),
      queuePaused: settings.queuePaused(inst),
      /** Posts that came due while it is paused. */
      held: settings.queuePaused(inst) ? postList.overdue(inst).length : 0,
      diskFull: inst.diskFull,
      counts: c,
      undated: postList.undated(inst),
      publishingSoon: postList.publishingSoon(inst),
      /** Posts that are due where only the person can post them. */
      waiting: waiting(inst).map(({ id, channelId, text, name }) => ({
        id,
        channelId,
        text: snip(orFile(inst, id, text)),
        name,
      })),
      unread: unreadCount(inst),
      // For Full sessions, who can fix it: backups set up and the last try failed, with when the
      // last good one was (null if none yet).
      backupFailing:
        failing?.error && backup.storage(inst) ? { lastAt: failing.last?.at ?? null } : null,
      channels: channels.summaries(inst),
      groups: groups.list(inst),
      /** Groups whose numbers anyone with a link sees; `all`: every channel. */
      sharedReports: shareReport.reports(inst),
      /** Every label some post has. */
      labels: labels.used(inst),
      /** For Full sessions, who can upgrade it. */
      updates: allows(actor.scope, 'full') ? updates.status(inst) : null,
      /** Who the pages behind the links you send are from. */
      by: from(inst),
      linksPage: linksState(inst),
      /** Some device gets notifications. */
      notified: push.heard(inst),
    }
  }),

  settings: {
    /** Not in the state: looking a name up can take a while. */
    reach: read.handler(({ context }) => reach(context.inst)),
    saveGeneral: full
      .input(
        z.object({
          workspaceName: z.string().transform(oneLine).pipe(z.string().max(80)).optional(),
          timezone: z.string().optional(),
          defaultTime: z.string().optional(),
          weekStart: z.enum(WEEK_STARTS).optional(),
          /** 0: no goal. */
          weeklyGoal: z.number().int().min(0).max(100).optional(),
          /** Your websites, as typed: links to them say which channel they are on. */
          sites: z.string().max(1000).optional(),
          /** Links to them come by here first, and who presses them is counted. */
          countClicks: z.boolean().optional(),
          /** With a new time zone: scheduled posts keep their time on the clock, not their moment. */
          keepClock: z.boolean().optional(),
        }),
      )
      .handler(({ input: { keepClock, sites, ...input }, context }) => {
        const { inst, actor } = context
        const own = sites === undefined ? undefined : settings.sitesIn(sites)
        const before = settings.general(inst)
        const r = inst.db.transaction(() => {
          const now = settings.saveGeneral(inst, { ...input, sites: own })
          if (keepClock && now.timezone !== before.timezone)
            many.keepClockTimes(inst, actor, before.timezone)
          return now
        })
        const changed = [
          r.workspaceName !== before.workspaceName && `the workspace name to “${r.workspaceName}”`,
          r.timezone !== before.timezone && `the time zone to ${r.timezone}`,
          r.defaultTime !== before.defaultTime && `the default posting time to ${r.defaultTime}`,
          r.weekStart !== before.weekStart && `the first day of the week to ${r.weekStart}`,
          r.weeklyGoal !== before.weeklyGoal &&
            `the goal to ${r.weeklyGoal ? `${r.weeklyGoal} a week` : 'none'}`,
          String(r.sites) !== String(before.sites) &&
            (r.sites.length ? `your website to ${andList(r.sites)}` : 'your website to none'),
        ].filter((x) => x !== false)
        if (changed.length)
          context.inst.audit.add(context.actor, 'settings.general', `Changed ${andList(changed)}`)
        if (r.countClicks !== before.countClicks)
          inst.audit.add(
            actor,
            'settings.general',
            `${r.countClicks ? 'Turned on' : 'Turned off'} counting clicks on links to your website`,
          )
        return r
      }),
    /** Shown on the pages behind the links you send. A file in base64; null: none. */
    setLogo: full
      .input(z.object({ picture: z.base64().max(7_000_000).nullable() }))
      .handler(({ input, context }) => setLogo(context.inst, context.actor, input.picture)),
    /** The page for the one link of a profile on Instagram or TikTok. */
    saveLinks: full
      .input(linksInput)
      .handler(({ input, context }) => saveLinks(context.inst, context.actor, input)),
    savePublicUrl: full
      .input(z.object({ url: z.string().max(500) }))
      .handler(({ input, context }) => {
        const u = settings.setPublicUrl(context.inst, context.actor, input.url)
        // At another path the browser would not send its cookie: this device stays signed in.
        const token = sessionToken(context.req)
        if (u.pathname !== context.baseUrl.pathname && token)
          context.resHeaders.append('set-cookie', sessionCookie(u, context.req, token))
        return { baseUrl: u.toString() }
      }),
    /** `timezone` is the browser's, kept unless one was already picked (the server's is often UTC). */
    finishSetup: full
      .input(z.object({ timezone: z.string().optional() }).optional())
      .handler(({ input, context }) => {
        const zone = input?.timezone && zoneName(input.timezone)
        const pick = !!zone && context.inst.settings.get('timezone', null) === null
        if (pick) context.inst.settings.set('timezone', zone)
        // Finished already (on another device that still showed Setup): only a time zone it picks
        // is new.
        if (settings.setupDone(context.inst)) {
          if (pick)
            context.inst.audit.add(context.actor, 'settings.general', `Time zone set to ${zone}`)
          return { ok: true }
        }
        context.inst.settings.set('setupDone', true)
        context.inst.audit.add(
          context.actor,
          'settings.setup',
          pick ? `Finished setup (time zone ${zone})` : 'Finished setup',
        )
        return { ok: true }
      }),
    checkUpdates: full
      .input(z.object({ on: z.boolean() }))
      .handler(({ input, context }) => updates.setChecks(context.inst, context.actor, input.on)),
    setQueuePaused: full
      .input(
        z.object({
          paused: z.boolean(),
          /** On resume, what came due meanwhile goes out now, or at the next free posting times. */
          held: z.enum(['now', 'later']).default('now'),
        }),
      )
      .handler(async ({ input: { paused, held }, context: { inst, actor } }) => {
        // Already so (another device did it): nothing changes, nothing is logged.
        const same = () => settings.queuePaused(inst) === paused
        // Before it is resumed: none of them starts meanwhile.
        const moved = !same() && !paused && held === 'later' ? await many.spread(inst, actor) : 0
        if (!same()) {
          settings.setQueuePaused(inst, paused)
          inst.audit.add(actor, 'queue.pause', paused ? 'Paused the queue' : 'Resumed the queue')
        }
        // Posts that came due while paused go out at once: say how many.
        return { paused, moved, due: paused ? 0 : postList.overdue(inst).length }
      }),
  },

  channels: {
    list: read.handler(({ context }) => channels.list(context.inst)),
    platforms: read.handler(({ context }) => channels.platforms(context.inst)),
    profile: read
      .input(z.object({ id: z.string() }))
      .handler(({ input, context }) => profile(context.inst, input.id)),
    add: full
      .input(z.object({ platform: z.string(), app: z.string().nullable().optional() }))
      .handler(({ input, context }) => {
        const ch = channels.add(context.inst, input.platform, input.app)
        context.inst.audit.add(
          context.actor,
          'channel.add',
          (ch.byHand ? 'Added a reminder' : `Added a new account on ${ch.platformName}`) +
            (ch.app?.shared.length ? `, on the same app as ${andList(ch.app.shared)}` : ''),
          ch.id,
        )
        return ch
      }),
    remove: full.input(z.object({ id: z.string() })).handler(async ({ input, context }) => {
      const name = channels.nameOf(context.inst, input.id)
      const r = channels.remove(context.inst, input.id)
      const back = r.drafted
        ? `. ${r.drafted === 1 ? '1 post' : `${r.drafted} posts`} not out yet had no other channel and went back to drafts`
        : ''
      context.inst.audit.add(context.actor, 'channel.remove', `Removed ${name}${back}`, input.id)
      groups.dropEmpty(context.inst, context.actor)
      await lookAhead(context.inst, false)
      return r
    }),
    setEnabled: full
      .input(z.object({ id: z.string(), enabled: z.boolean() }))
      .handler(async ({ input, context }) => {
        // Already so (a double-click, another tab): nothing changes, so nothing is logged.
        const was = channels.row(context.inst, input.id).enabled
        const ch = channels.setEnabled(context.inst, input.id, input.enabled)
        if (was !== input.enabled)
          context.inst.audit.add(
            context.actor,
            'channel.enable',
            `${input.enabled ? 'Turned on' : 'Turned off'} ${ch.name}`,
            input.id,
          )
        await lookAhead(context.inst, false)
        // Turned off, its scheduled posts won't go out there: say how many.
        return {
          ...ch,
          scheduled: input.enabled ? 0 : postList.scheduledOn(context.inst, input.id),
        }
      }),
    saveKeys: full
      .input(z.object({ id: z.string(), keys: z.record(z.string(), z.string().max(4000)) }))
      .handler(({ input, context }) => {
        const { channel: ch, changes } = channels.saveKeys(context.inst, input.id, input.keys)
        if (changes.length)
          context.inst.audit.add(
            context.actor,
            'channel.keys',
            `Changed ${ch.name} keys: ${andList(changes)}`,
            input.id,
          )
        return ch
      }),
    test: full.input(z.object({ id: z.string() })).handler(async ({ input, context }) => {
      const r = await channels.test(context.inst, input.id)
      context.inst.audit.add(
        context.actor,
        'channel.test',
        `Tested ${r.channel.name}: ${r.ok ? `connected as ${r.account.name}${channels.serves(r.also)}` : 'failed'}`,
        input.id,
      )
      await lookAhead(context.inst)
      return r
    }),
    connect: full.input(z.object({ id: z.string() })).handler(async ({ input, context }) => ({
      url: await channels.startOAuth(context.inst, input.id),
    })),
    /** A link with which someone else signs in for it, on their own device. */
    link: full
      .input(z.object({ id: z.string() }))
      .handler(({ input, context }) => signInLink.get(context.inst, input.id)),
    setLink: full
      .input(z.object({ id: z.string(), on: z.boolean() }))
      .handler(({ input, context }) =>
        signInLink.set(context.inst, context.actor, input.id, input.on),
      ),
    /** Open to anyone with that link, as are the next three. */
    invited: pub
      .input(z.object({ link: z.string().max(200) }))
      .handler(({ input, context }) => signInLink.about(context.inst, input.link)),
    invitedAll: pub
      .input(z.object({ link: z.string().max(200) }))
      .handler(({ input, context }) => signInLink.aboutAll(context.inst, input.link)),
    connectInvited: pub
      .input(z.object({ link: z.string().max(200) }))
      .handler(async ({ input, context }) => ({
        url: await signInLink.start(context.inst, input.link),
      })),
    pasteInvited: pub
      .input(
        z.object({
          link: z.string().max(200),
          keys: z.record(z.string().max(50), z.string().max(500)),
        }),
      )
      .handler(async ({ input, context }) => {
        await signInLink.paste(context.inst, input.link, input.keys)
        return { ok: true }
      }),
    /** The address the browser ended at, where the platform cannot send people back to this server. */
    pasteBack: full
      .input(z.object({ id: z.string(), address: z.string().max(5000) }))
      .handler(({ input, context }) =>
        channels.pasteBack(context.inst, context.actor, input.id, input.address),
      ),
    setFeature: full
      .input(
        z.object({
          id: z.string(),
          feature: z.enum(Object.keys(FEATURES) as [Feature, ...Feature[]]),
          on: z.boolean(),
        }),
      )
      .handler(({ input, context }) => {
        const was = channels.describe(context.inst, input.id).features[input.feature]
        const ch = channels.setFeature(context.inst, input.id, input.feature, input.on)
        // Already so (a double-click, another tab): nothing is logged.
        if (was !== input.on)
          context.inst.audit.add(
            context.actor,
            'channel.feature',
            `${input.on ? 'Turned on' : 'Turned off'} ${FEATURES[input.feature].name} for ${ch.name}`,
            input.id,
          )
        return ch
      }),
    choose: full
      .input(z.object({ id: z.string(), accountId: z.string() }))
      .handler(async ({ input, context }) => {
        // Named before: after, the name says the new account.
        const name = channels.nameOf(context.inst, input.id)
        const ch = await channels.choose(context.inst, input.id, input.accountId)
        context.inst.audit.add(
          context.actor,
          'channel.choose',
          `Set ${name} to post as ${ch.account?.name}`,
          input.id,
        )
        return ch
      }),
    addOther: full
      .input(z.object({ id: z.string(), platform: z.string(), accountId: z.string() }))
      .handler(async ({ input, context }) => {
        const name = channels.nameOf(context.inst, input.id)
        const ch = await channels.addOther(context.inst, input.id, input.platform, input.accountId)
        context.inst.audit.add(
          context.actor,
          'channel.add',
          `Added ${ch.account?.name} on ${ch.platformName}, with the sign-in of ${name}`,
          ch.id,
        )
        return ch
      }),
    disconnect: full.input(z.object({ id: z.string() })).handler(({ input, context }) => {
      // Named before, while the name still says which account it was.
      const name = channels.nameOf(context.inst, input.id)
      const ch = channels.disconnect(context.inst, input.id)
      context.inst.audit.add(context.actor, 'channel.disconnect', `Disconnected ${name}`, input.id)
      return { ...ch, scheduled: postList.scheduledOn(context.inst, input.id) }
    }),
    setInboxEvery: full
      .input(z.object({ id: z.string(), minutes: z.number().int() }))
      .handler(({ input, context }) => {
        const was = channels.describe(context.inst, input.id).inbox?.every
        const ch = channels.setInboxEvery(context.inst, input.id, input.minutes)
        if (was !== input.minutes)
          context.inst.audit.add(
            context.actor,
            'channel.inbox',
            input.minutes
              ? `Set ${ch.name} to check for replies ${channels.INBOX_CHOICES.find((x) => x.minutes === input.minutes)!.label.toLowerCase()}`
              : `Turned off reply checks for ${ch.name}`,
            input.id,
          )
        return ch
      }),
    // For readers elsewhere: its posting times are on their clock. Null: on yours.
    setTimezone: full
      .input(z.object({ id: z.string(), timezone: z.string().nullable() }))
      .handler(({ input, context: { inst, actor } }) => {
        const was = channels.row(inst, input.id).timezone
        const now = channels.setTimezone(inst, input.id, input.timezone)
        if (now !== was)
          inst.audit.add(
            actor,
            'channel.timezone',
            `Set ${channels.nameOf(inst, input.id)} posting times to ${now ? `the time in ${now.replaceAll('_', ' ')}` : 'your own time zone'}`,
            input.id,
          )
        return { timezone: now }
      }),
    // On Instagram and Facebook: where the shop is, on every post.
    setPlace: full
      .input(z.object({ id: z.string(), on: z.boolean() }))
      .handler(async ({ input, context: { inst, actor } }) => {
        const place = await channels.setPlace(inst, input.id, input.on)
        const name = channels.nameOf(inst, input.id)
        inst.audit.add(
          actor,
          'channel.place',
          place
            ? `Put ${place} on every post on ${name}`
            : `Took the place off new posts on ${name}`,
          input.id,
        )
        return { place }
      }),
    setPostingTimes: full
      // All times at once, or one time added or removed: a device that has not seen a change made
      // elsewhere does not undo it.
      .input(
        z.object({
          id: z.string(),
          times: z.array(z.string()).max(48).optional(),
          add: z.string().optional(),
          remove: z.string().optional(),
        }),
      )
      .handler(({ input, context }) => {
        const before = channels.row(context.inst, input.id).postingTimes.join()
        const t = channels.setPostingTimes(context.inst, input.id, input)
        if (t.join() !== before)
          context.inst.audit.add(
            context.actor,
            'channel.times',
            `Set ${channels.nameOf(context.inst, input.id)} posting times to ${andList(t.map(slotText)) || 'none'}`,
            input.id,
          )
        return t
      }),
  },

  groups: {
    save: full
      .input(groups.saveInput)
      .handler(({ input, context }) => groups.save(context.inst, context.actor, input)),
    remove: full
      .input(z.object({ id: z.string() }))
      .handler(({ input, context }) => groups.remove(context.inst, context.actor, input.id)),
    share: write
      .input(z.object({ id: z.string(), on: z.boolean() }))
      .handler(({ input, context }) =>
        share.sharePlan(context.inst, context.actor, input.id, input.on),
      ),
    setLikedGoOut: write
      .input(z.object({ id: z.string(), on: z.boolean() }))
      .handler(({ input, context }) =>
        share.setLikedGoOut(context.inst, context.actor, input.id, input.on),
      ),
    /** A link with which someone else connects its accounts, on their own device. */
    link: full
      .input(z.object({ id: z.string() }))
      .handler(({ input, context }) => signInLink.getAll(context.inst, input.id)),
    setLink: full
      .input(z.object({ id: z.string(), on: z.boolean() }))
      .handler(({ input, context }) =>
        signInLink.setAll(context.inst, context.actor, input.id, input.on),
      ),
  },

  /** Shared folders and albums whose new files come to the library. */
  followedFolders: {
    list: write.handler(({ context }) => followedFolders.list(context.inst)),
    add: write
      .input(z.object({ link: aLink }))
      .handler(({ input, context }) =>
        followedFolders.add(context.inst, context.actor, input.link),
      ),
    remove: write
      .input(z.object({ id: z.string() }))
      .handler(({ input, context }) =>
        followedFolders.remove(context.inst, context.actor, input.id),
      ),
  },

  /** Google Sheets whose rows become posts, for as long as they are followed. */
  followedSheets: {
    list: full.handler(({ context }) => followedSheets.list(context.inst)),
    add: full
      .input(followedSheets.addInput)
      .handler(({ input, context }) => followedSheets.add(context.inst, context.actor, input)),
    remove: full
      .input(z.object({ id: z.string() }))
      .handler(({ input, context }) =>
        followedSheets.remove(context.inst, context.actor, input.id),
      ),
    look: full
      .input(z.object({ id: z.string() }))
      .handler(({ input, context }) => followedSheets.look(context.inst, input.id)),
  },

  /** Blogs whose new articles become posts. */
  feeds: {
    list: full.handler(({ context }) => feeds.list(context.inst)),
    add: full
      .input(feeds.addInput)
      .handler(({ input, context }) => feeds.add(context.inst, context.actor, input)),
    change: full
      .input(feeds.changeInput)
      .handler(({ input, context }) => feeds.change(context.inst, context.actor, input)),
    remove: full
      .input(z.object({ id: z.string() }))
      .handler(({ input, context }) => feeds.remove(context.inst, context.actor, input.id)),
    /** What a blog wrote before, and posts of those picked. */
    older: full
      .input(z.object({ id: z.string() }))
      .handler(({ input, context }) => older.list(context.inst, input.id)),
    shareOlder: full
      .input(older.makeInput)
      .handler(({ input, context }) => older.make(context.inst, input)),
  },

  /** A link to the posts for the person's own calendar app. It is shown once, when it is made. */
  calendarLink: {
    get: full.handler(({ context }) => calendarLink.linked(context.inst)),
    make: full.handler(({ context }) => calendarLink.make(context.inst, context.actor)),
    off: full.handler(({ context }) => calendarLink.off(context.inst, context.actor)),
  },

  /** Holidays and events of other calendars, shown on the days of this one. */
  otherCalendars: {
    list: full.handler(({ context }) => otherCalendars.list(context.inst)),
    add: full
      .input(otherCalendars.addInput)
      .handler(({ input, context }) => otherCalendars.add(context.inst, context.actor, input)),
    remove: full
      .input(z.object({ id: z.string() }))
      .handler(({ input, context }) =>
        otherCalendars.remove(context.inst, context.actor, input.id),
      ),
    days: read
      .input(otherCalendars.daysInput)
      .handler(({ input, context }) => otherCalendars.days(context.inst, input)),
  },

  /** Notes of one's own on the days of the Calendar. */
  dayNotes: {
    list: read.handler(({ context }) => dayNotes.list(context.inst)),
    add: draft
      .input(dayNotes.noteInput)
      .handler(({ input, context }) => dayNotes.add(context.inst, context.actor, input)),
    remove: draft
      .input(z.object({ id: z.string() }))
      .handler(({ input, context }) => dayNotes.remove(context.inst, context.actor, input.id)),
  },

  /** Saved texts: words to use again in posts and replies. */
  texts: {
    list: read.handler(({ context }) => texts.list(context.inst)),
    save: draft
      .input(z.object({ text: rules.words.trim().min(1).max(5000) }))
      .handler(({ input, context }) => texts.save(context.inst, context.actor, input.text)),
    remove: draft
      .input(z.object({ text: z.string() }))
      .handler(({ input, context }) => texts.remove(context.inst, context.actor, input.text)),
  },

  /** Who an @name of the person's own is on each platform. */
  mentions: {
    save: draft
      .input(z.object({ name: z.string(), on: z.record(z.string(), z.string().max(300)) }))
      .handler(({ input, context }) => mentions.save(context.inst, context.actor, input)),
    remove: draft
      .input(z.object({ name: z.string() }))
      .handler(({ input, context }) => mentions.remove(context.inst, context.actor, input.name)),
  },

  posts: {
    list: read
      .input(
        z.object({
          from: z.date().optional(),
          to: z.date().optional(),
          status: z.array(z.enum(POST_STATUSES)).optional(),
          /** Only posts to any of these channels (Show posts for: a group or one channel). */
          channels: z.array(z.string()).max(100).optional(),
          /** Only posts with this label. */
          label: z.string().optional(),
          /** Only posts with this file. */
          file: z.string().optional(),
          /** Only posts with all these words. */
          q: z.string().max(500).optional(),
          order: z.enum(['newest', 'next']).optional(),
          /** Default 1000, or no cap with both from and to. */
          limit: z.number().int().min(1).optional(),
        }),
      )
      .handler(({ input, context }) => postList.list(context.inst, input)),
    /** The posts of the calendar's days. One that repeats is on each of its later times too. */
    calendar: read
      .input(
        z.object({
          from: z.date(),
          to: z.date(),
          channels: z.array(z.string()).max(100).optional(),
          label: z.string().optional(),
        }),
      )
      .handler(({ input, context }) => [
        ...postList.list(context.inst, input).map((p) => ({ ...p, again: false })),
        ...postList.repeats(context.inst, input).map((p) => ({ ...p, again: true })),
      ]),
    /** How this week and the next stand against the posts a week the person aims for. */
    goal: read.handler(({ context }) => goal(context.inst)),
    /** Posts by status to any of these channels, with these words (`state` has the counts for all). */
    counts: read
      .input(
        z.object({
          channels: z.array(z.string()).max(100).optional(),
          label: z.string().optional(),
          q: z.string().max(500).optional(),
        }),
      )
      .handler(({ input, context }) => postList.counts(context.inst, input)),
    get: read
      .input(z.object({ id: z.string() }))
      .handler(({ input, context }) => postList.get(context.inst, input.id)),
    save: draft.input(rules.saveInput).handler(async ({ input, context }) => {
      if (input.id) await posts.findLost(context.inst, input.id)
      const p = posts.save(context.inst, context.actor, input)
      if (!input.id) draftedBy(context.inst, context.actor, 'post', [p.id])
      return {
        ...p,
        // As it is now: another device may have paused the queue since this page last looked.
        queuePaused: settings.queuePaused(context.inst),
      }
    }),
    /** Into the queue as one post for each time its channels have next. */
    saveApart: write.input(rules.saveInput).handler(async ({ input, context }) => {
      if (input.id) await posts.findLost(context.inst, input.id)
      return {
        ...posts.saveApart(context.inst, context.actor, input),
        queuePaused: settings.queuePaused(context.inst),
      }
    }),
    saveDrafts: draft
      .input(many.draftsInput)
      .handler(({ input, context }) => many.saveDrafts(context.inst, context.actor, input)),
    /** What waits in Buffer, for the person to look over and add as drafts. */
    fromBuffer: draft
      .input(
        z.object({
          key: z
            .string()
            .overwrite(shown)
            .max(1000)
            .regex(/^[!-~]+$/, 'This is not a key of Buffer.')
            .optional(),
        }),
      )
      .handler(({ input, context }) => fromBuffer(context.inst, input.key)),
    /** Of a sheet used every week, the rows that were added before. */
    here: draft
      .input(z.object({ texts: z.array(rules.words.max(70_000)).max(5000) }))
      .handler(({ input, context }) => many.here(context.inst, input.texts)),
    /** The cells of a spreadsheet behind a link, for the same. */
    fromSheet: draft
      .input(z.object({ link: z.string().max(2000), key: followedSheets.sheetKey.optional() }))
      .handler(
        async ({ input, context }) => (await fromSheet(context.inst, input.link, input.key)).tabs,
      ),
    remove: draft
      .input(z.object({ id: z.string(), byHand: z.boolean().optional() }))
      .handler(({ input, context }) =>
        posts.remove(context.inst, context.actor, input.id, input.byHand),
      ),
    removeDrafts: draft
      .input(z.object({ ids: postIds }))
      .handler(({ input, context }) => many.removeDrafts(context.inst, context.actor, input.ids)),
    move: draft
      .input(z.object({ id: z.string(), at: z.date() }))
      .handler(async ({ input, context }) => {
        await posts.findLost(context.inst, input.id)
        return posts.move(context.inst, context.actor, input.id, input.at)
      }),
    share: write
      .input(z.object({ id: z.string(), on: z.boolean() }))
      .handler(({ input, context }) =>
        share.share(context.inst, context.actor, input.id, input.on),
      ),
    /** Apart from the state, as it reads every post in these plans. */
    unanswered: read.handler(({ context }) => share.unanswered(context.inst)),
    /** Open to anyone with the link. */
    shared: pub
      .input(z.object({ key: z.string().max(200) }))
      .handler(({ input, context }) => share.shared(context.inst, input.key)),
    /** So is this: what they say of it. */
    remark: pub
      .input(
        z.object({
          key: z.string().max(200),
          id: z.string(),
          seen: z.string(),
          ok: z.boolean(),
          text: z.string().max(2000),
          words: rules.words.max(10_000).optional(),
          by: z.string().max(60).transform(clean).optional(),
        }),
      )
      .handler(({ input: { key, ...said }, context }) => share.remark(context.inst, key, said)),
    swap: write
      .input(z.object({ id: z.string(), with: z.string() }))
      .handler(async ({ input, context }) => {
        await Promise.all([input.id, input.with].map((id) => posts.findLost(context.inst, id)))
        return posts.swap(context.inst, context.actor, input.id, input.with)
      }),
    retry: write
      .input(z.object({ id: z.string() }))
      .handler(({ input, context }) => posts.retry(context.inst, context.actor, input.id)),
    markPublished: write
      .input(z.object({ id: z.string() }))
      .handler(({ input, context }) => markPublished(context.inst, context.actor, input.id)),
    cancelRepost: write
      .input(z.object({ id: z.string() }))
      .handler(({ input, context }) => cancelRepost(context.inst, context.actor, input.id)),
    cancelLikedComment: write
      .input(z.object({ id: z.string() }))
      .handler(({ input, context }) => cancelLikedComment(context.inst, context.actor, input.id)),
    answerWord: write
      .input(rules.wordAnswerInput)
      .handler(({ input, context }) => setWordAnswer(context.inst, context.actor, input)),
    cancelRemove: write
      .input(z.object({ id: z.string() }))
      .handler(({ input, context }) => cancelRemove(context.inst, context.actor, input.id)),
    retryAll: write
      .input(z.object({ ids: postIds, later: z.boolean().optional() }))
      .handler(({ input, context }) =>
        many.retryAll(context.inst, context.actor, input.ids, input.later),
      ),
    music: draft
      .input(z.object({ channel: z.string(), words: z.string().max(200) }))
      .handler(({ input, context }) => music.find(context.inst, input.channel, input.words)),
    /** The names of a channel's playlists, boards or categories. */
    lists: draft
      .input(z.object({ channel: z.string(), of: z.enum(rules.LISTS) }))
      .handler(({ input, context }) =>
        asked(context.inst, input.channel, (p, ctx) => p[input.of]?.(ctx) ?? []),
      ),
    people: draft
      .input(z.object({ channel: z.string(), words: z.string().min(1).max(200) }))
      .handler(({ input, context }) => people.find(context.inst, input.channel, input.words)),
    /** Those of your posts, to put in again. */
    hashtags: read
      .input(z.object({ channels: z.array(z.string()).max(1000) }))
      .handler(({ input, context }) => hashtags.used(context.inst, input.channels)),
    topics: read
      .input(z.object({ channels: z.array(z.string()).max(1000) }))
      .handler(({ input, context }) => hashtags.topics(context.inst, input.channels)),
    votes: read
      .input(z.object({ id: z.string(), channel: z.string() }))
      .handler(({ input, context }) => votes(context.inst, input.id, input.channel)),
    joined: read
      .input(z.object({ id: z.string() }))
      .handler(({ input, context }) => joined(context.inst, input.id)),
    /** A post on a reminder channel, once the person posted it there. */
    posted: write
      .input(z.object({ id: z.string(), channel: z.string() }))
      .handler(({ input, context }) =>
        byHand.posted(context.inst, context.actor, input.id, input.channel),
      ),
    setLink: write
      .input(z.object({ id: z.string(), channel: z.string(), url: byHand.pageLink }))
      .handler(({ input, context }) =>
        byHand.setLink(context.inst, context.actor, input.id, input.channel, input.url),
      ),
    /** Where a post that is out leads to on the links page. */
    setBioLink: write
      .input(z.object({ id: z.string(), url: byHand.pageLink.nullable() }))
      .handler(({ input, context }) =>
        setBioLink(context.inst, context.actor, input.id, input.url),
      ),
    tomorrow: write
      .input(z.object({ id: z.string(), channel: z.string() }))
      .handler(({ input, context }) =>
        byHand.tomorrow(context.inst, context.actor, input.id, input.channel),
      ),
    skip: write
      .input(z.object({ id: z.string(), channel: z.string() }))
      .handler(({ input, context }) =>
        byHand.skip(context.inst, context.actor, input.id, input.channel),
      ),
    comment: write
      .input(rules.commentInput)
      .handler(({ input, context }) => comment(context.inst, context.actor, input)),
    reword: write
      .input(rewordInput)
      .handler(({ input, context }) => reword(context.inst, context.actor, input)),
    /** How many scheduled posts do not go to a channel, and adding it to them. */
    countWithout: read
      .input(z.object({ channel: z.string() }))
      .handler(({ input, context }) => many.countWithout(context.inst, input.channel)),
    addChannel: write
      .input(z.object({ channel: z.string() }))
      .handler(({ input, context }) => many.addChannel(context.inst, context.actor, input.channel)),
    /** How many scheduled posts are still at a posting time that was changed, and moving them. */
    atOldTimes: read
      .input(oldTimes)
      .handler(({ input, context }) => many.atOldTimes(context.inst, input).length),
    leaveOldTimes: write
      .input(oldTimes)
      .handler(({ input, context }) => many.leaveOldTimes(context.inst, context.actor, input)),
    replaceWords: write
      .input(
        z.object({ ids: postIds, find: rules.words.min(1).max(500), by: rules.words.max(500) }),
      )
      .handler(({ input, context }) => many.replaceWords(context.inst, context.actor, input)),
    moveDays: write
      .input(
        z.object({
          ids: postIds,
          days: z
            .int()
            .min(-365)
            .max(365)
            .refine((n) => n),
        }),
      )
      .handler(({ input, context }) => many.moveDays(context.inst, context.actor, input)),
    copyDays: draft
      .input(
        z.object({ ids: postIds, days: z.int().min(1).max(999), key: z.string().min(16).max(60) }),
      )
      .handler(({ input, context }) => many.copyDays(context.inst, context.actor, input)),
    /** Puts labels on posts, or takes them off: sent ones too. */
    label: write
      .input(
        z.object({
          ids: postIds,
          add: rules.labels.default([]),
          remove: rules.labels.default([]),
        }),
      )
      .handler(({ input, context }) => labels.change(context.inst, context.actor, input)),
    /** Adds the account's posts that were not made here, so Analytics counts them. */
    bringIn: write
      .input(z.object({ channel: z.string() }))
      .handler(({ input, context }) => outside.bringIn(context.inst, context.actor, input.channel)),
    /** Copies the photos or video of a post that is out from its channel, for a post like it. */
    bringFiles: draft
      .input(z.object({ id: z.string() }))
      .handler(({ input, context }) => outside.bringFiles(context.inst, context.actor, input.id)),
    toDrafts: write
      .input(z.object({ ids: postIds }))
      .handler(({ input, context }) => many.toDrafts(context.inst, context.actor, input.ids)),
    scheduleAll: write
      .input(z.object({ ids: postIds }))
      .handler(({ input, context }) => many.scheduleAll(context.inst, context.actor, input.ids)),
    /** An article as HTML, for its preview. */
    article: read
      .input(z.object({ text: z.string().max(70_000), look: z.string().max(50).optional() }))
      .handler(({ input }) => preview(input.text, input.look)),
    /** The words and photos of a Google Doc. */
    fromDoc: draft
      .input(z.object({ link: z.string().max(2000) }))
      .handler(({ input, context }) => fromDoc(context.inst, context.actor, input.link)),
    /** A document someone pastes, as the Markdown of an article. */
    fromHtml: draft
      .input(z.object({ html: z.string().max(5_000_000) }))
      .handler(({ input }) => fromHtml(input.html, 'about:blank')),
    linkCard: draft
      .input(z.object({ url: z.url({ protocol: /^https?$/ }).max(2000) }))
      .handler(({ input, context }) => posts.linkCard(context.inst, input.url)),
    nextSlot: read
      .input(
        z.object({
          channels: z.array(z.string()),
          labels: z.array(z.string()).default([]),
          exceptPost: z.string().optional(),
        }),
      )
      .handler(({ input, context }) => {
        try {
          const { channels, labels, exceptPost } = input
          const at = slots.nextSlot(context.inst, channels, labels, context.inst.now(), exceptPost)
          // The time it can have by going before those that wait.
          const [next] = slots.inLine(context.inst, channels, labels, at, exceptPost)
          const own = slots.ownSlots(context.inst, channels, labels, exceptPost)
          return { at, first: next?.at ?? null, own, reason: null }
        } catch (e) {
          if (!(e instanceof UserError)) throw e
          return { at: null, first: null, own: [], reason: e.message }
        }
      }),
    openTimes: read
      .input(
        z.object({
          dates: z.array(z.string().refine(isDate, 'Use a date like 2026-11-26')).max(100),
          // Only these channels ("Show posts for"); all turned-on ones when left out.
          channels: z.array(z.string()).optional(),
        }),
      )
      .handler(({ input, context }) => slots.openTimes(context.inst, input.dates, input.channels)),
    check: read.input(rules.saveInput).handler(({ input, context }) => {
      const wrong = problems(context.inst, input)
      return {
        problems: wrong,
        leaveOut: wrong.length ? toLeaveOut(context.inst, input) : [],
        copies: toCopy(context.inst, input),
        twin: postList.twin(context.inst, input),
      }
    }),
  },

  media: {
    /** Who asked for files, for the page on which they are added (see upload_media). */
    pass: pub.input(z.object({ pass: z.string().max(200) })).handler(({ input, context }) => {
      return askForFiles.about(context.inst, input.pass)
    }),
    /** A link with which others add files, without a sign-in. */
    link: write.handler(({ context }) => askForFiles.link(context.inst)),
    setLink: write
      .input(z.object({ on: z.boolean() }))
      .handler(({ input, context }) => askForFiles.setLink(context.inst, context.actor, input.on)),
    list: read.handler(({ context }) => {
      const items = media.list(context.inst)
      return {
        items,
        bytes: items.reduce((n, m) => n + m.size, 0),
        /** What is left on the server's disk. */
        free: freeOn(context.inst.dataDir),
      }
    }),
    /** The files of the posts with these words. */
    inPosts: read
      .input(z.object({ q: z.string().max(100) }))
      .handler(({ input, context }) => postList.filesSaying(context.inst, input.q)),
    /** A file named by its link, pasted or in a spreadsheet. */
    fromLink: draft
      .input(
        z.object({
          url: aLink,
          wait: z.string().optional(),
        }),
      )
      .handler(({ input: { url, wait }, context: { inst, actor } }) =>
        longWork(inst, wait, () => media.fromLink(inst, actor, url)),
      ),
    setAlt: draft
      .input(
        z.object({
          id: z.string(),
          alt: z.string().max(MAX_ALT, `Alt text takes at most ${MAX_ALT} characters.`),
        }),
      )
      .handler(({ input, context }) =>
        media.setAlt(context.inst, context.actor, input.id, input.alt),
      ),
    label: draft
      .input(
        z.object({
          ids: z.array(z.string()).min(1).max(10_000),
          add: rules.labels.default([]),
          remove: rules.labels.default([]),
        }),
      )
      .handler(({ input, context }) => labels.changeFiles(context.inst, context.actor, input)),
    setSubtitles: draft
      .input(
        z.object({
          id: z.string(),
          to: z
            .object({ lang: z.enum(LANGUAGES), text: z.string().max(1_000_000).optional() })
            .nullable(),
        }),
      )
      .handler(({ input, context }) =>
        media.setSubtitles(context.inst, context.actor, input.id, input.to),
      ),
    remove: write
      .input(z.object({ id: z.string() }))
      .handler(({ input, context }) => media.remove(context.inst, context.actor, input.id)),
    /** Of these files, those no post uses, or only posts that went out long ago. */
    removeUnneeded: write
      .input(z.object({ ids: z.array(z.string()).min(1).max(10_000) }))
      .handler(({ input, context }) =>
        media.removeUnneeded(context.inst, context.actor, input.ids),
      ),
  },

  inbox: {
    threads: read
      .input(
        z.object({
          filter: z.enum(['all', 'unread', 'done']).optional(),
          channels: z.array(z.string()).optional(),
          post: z.string().optional(),
          /** Only conversations with all these words, in a message or a name. The counts too. */
          q: z.string().max(100).optional(),
          limit: z.number().int().min(1).optional(),
        }),
      )
      .handler(({ input, context }) => inbox.threads(context.inst, input)),
    thread: read.input(z.object({ key: z.string() })).handler(({ input, context }) => {
      if (allows(context.actor.scope, 'draft')) inbox.markRead(context.inst, input.key)
      return inbox.thread(context.inst, input.key)
    }),
    setDone: draft
      // `seen`: the thread's `latest` on screen, so one that came in meanwhile is not finished unseen.
      .input(z.object({ key: z.string(), done: z.boolean(), seen: z.string().optional() }))
      .handler(({ input, context }) =>
        inbox.setDone(context.inst, context.actor, input.key, input.done, input.seen),
      ),
    markAllRead: draft
      .input(
        z.object({
          newest: z.string(),
          /** Only those about this post, or on these channels. */
          post: z.string().optional(),
          channels: z.array(z.string()).optional(),
        }),
      )
      .handler(({ input, context }) => inbox.markAllRead(context.inst, context.actor, input)),
    reply: write
      // `seen`: as for setDone, so a message that came in while you wrote is not the one answered.
      .input(
        z.object({
          key: z.string(),
          text: rules.words.max(10000),
          seen: z.string().optional(),
          photo: z.object({ id: z.string(), alt: z.string().max(MAX_ALT).optional() }).optional(),
        }),
      )
      .handler(({ input: { key, text, seen, photo }, context }) =>
        inbox.reply(context.inst, context.actor, key, text, seen, photo),
      ),
    /** Keeps a reply for someone with Write access to send. */
    suggest: draft
      .input(z.object({ key: z.string(), text: rules.words.max(10000), seen: z.string() }))
      .handler(({ input: { key, text, seen }, context }) => {
        const t = inbox.suggest(context.inst, context.actor, key, text, seen)
        draftedBy(context.inst, context.actor, 'reply', [key])
        return t
      }),
    like: write
      .input(z.object({ id: z.string(), on: z.boolean() }))
      .handler(({ input, context }) => inbox.like(context.inst, context.actor, input.id, input.on)),
    hide: write
      .input(z.object({ id: z.string(), on: z.boolean() }))
      .handler(({ input, context }) => inbox.hide(context.inst, context.actor, input.id, input.on)),
    answerInvite: write
      .input(z.object({ key: z.string(), yes: z.boolean() }))
      .handler(({ input, context }) =>
        inbox.answerInvite(context.inst, context.actor, input.key, input.yes),
      ),
    /** Deletes a reply of your own. */
    removeReply: write
      .input(z.object({ id: z.string() }))
      .handler(({ input, context }) => inbox.removeReply(context.inst, context.actor, input.id)),
    /** Which comments are hidden from other people as they come in. */
    hiding: read.handler(({ context }) => hideComments.rules(context.inst)),
    setHiding: full
      .input(hideComments.rulesInput)
      .handler(({ input, context }) => hideComments.setRules(context.inst, context.actor, input)),
    /** Words that bring posts of others to the Inbox. */
    watching: read.handler(({ context }) => watchWords.words(context.inst)),
    setWatching: full
      .input(watchWords.wordsInput)
      .handler(({ input, context: { inst, actor } }) => {
        const now = watchWords.setWords(inst, actor, input)
        // What was written in the last week is there in a moment.
        if (now.length)
          void inbox.sync(inst, { words: true }).catch((e) => inst.log.warn('watch', errMsg(e)))
        return now
      }),
    sync: write.handler(({ context }) => inbox.sync(context.inst)),
  },

  analytics: {
    report: read
      .input(
        z.object({
          ...analytics.PERIOD,
          channels: z.array(z.string()).optional(),
          all: z.boolean().optional(),
        }),
      )
      .handler(async ({ input, context: { inst } }) => {
        const r = await analytics.report(inst, input)
        return { ...r, top: r.top.map((t) => ({ ...t, file: postList.firstFile(inst, t.postId) })) }
      }),
    post: read
      .input(z.object({ id: z.string() }))
      .handler(({ input, context }) => analytics.ofPost(context.inst, input.id)),
    bestHours: read.handler(({ context }) => analytics.bestHours(context.inst)),
    /** Your accounts beside others like them. */
    compared: read.handler(({ context }) => compare.report(context.inst)),
    compare: write
      .input(
        z.object({ channel: z.string(), account: z.string().overwrite(shown).min(1).max(300) }),
      )
      .handler(({ input, context }) =>
        compare.add(context.inst, context.actor, input.channel, input.account),
      ),
    uncompare: write
      .input(z.object({ channel: z.string(), id: z.string() }))
      .handler(({ input, context }) =>
        compare.remove(context.inst, context.actor, input.channel, input.id),
      ),
    share: write
      .input(z.object({ id: z.string(), on: z.boolean() }))
      .handler(({ input, context }) =>
        shareReport.shareReport(context.inst, context.actor, input.id, input.on),
      ),
    note: write
      .input(z.object({ id: z.string(), note: shareReport.note }))
      .handler(({ input, context }) =>
        shareReport.setNote(context.inst, context.actor, input.id, input.note),
      ),
    /** Open to anyone with the link. */
    shared: pub
      .input(z.object({ key: z.string().max(200), ...analytics.PERIOD }))
      .handler(({ input: { key, ...period }, context }) =>
        shareReport.sharedReport(context.inst, key, period),
      ),
  },

  mcp: {
    state: read.handler(({ context }) => ({
      enabled: mcp.mcpEnabled(context.inst),
      url: context.inst.url('mcp'),
      tools: mcp.toolStates(context.inst),
      notes: settings.notesFor(context.inst),
      groups: mcpGroup.limits(context.inst),
      activity: mcp.activity(context.inst),
    })),
    setEnabled: full
      .input(z.object({ enabled: z.boolean() }))
      .handler(({ input, context }) => mcp.setEnabled(context.inst, context.actor, input.enabled)),
    setNotes: full
      .input(z.object({ notes: rules.words.trim().max(2000) }))
      .handler(({ input, context }) => mcp.setNotes(context.inst, context.actor, input.notes)),
    // The one channel group an app sees, by its token. Without a group: every channel.
    limit: draft
      .input(z.object({ id: z.string(), group: z.string().optional() }))
      .handler(({ input, context }) =>
        mcpGroup.limit(context.inst, context.actor, input.id, input.group),
      ),
    // A session can switch only tools its own scope may use.
    setTool: draft
      .input(z.object({ id: z.string(), on: z.boolean() }))
      .handler(({ input, context }) =>
        mcp.setTool(context.inst, context.actor, input.id, input.on),
      ),
    // An app asking to connect (oauth/authorize): `query` is what it added to the link.
    asking: read
      .input(z.object({ query: linkQuery }))
      .handler(({ input, context }) => signIn.asking(context.inst, input.query)),
    allow: draft
      .input(z.object({ query: linkQuery, scope: z.enum(SCOPES), group: z.string().optional() }))
      .handler(async ({ input, context }) => ({
        url: await signIn.allow(context.inst, context.actor, input.query, input.scope, input.group),
      })),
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
              Bun.file(join(inst.dataDir, BRAND.dbFile)).size +
              Bun.file(join(inst.dataDir, BRAND.dbFile + '-wal')).size,
          },
          { path: 'media/', what: 'Uploaded images and videos', size: dirSize(inst.files.root) },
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
        tried: lastTried(inst),
        nextAt: backup.nextAt(inst),
        ...list,
      }
    }),
    saveStorage: full.input(storageInput).handler(async ({ input, context }) => {
      await backup.saveStorage(context.inst, context.actor, input)
      return backup.describeStorage(context.inst)
    }),
    // What is typed, before it is saved.
    test: full.input(storageInput).handler(async ({ input, context }) => {
      await backup.testStorage(context.inst, input)
      return { ok: true }
    }),
    removePassword: full.handler(({ context }) => {
      backup.removePassword(context.inst, context.actor)
      return { ok: true }
    }),
    removeStorage: full.handler(({ context }) => {
      backup.removeStorage(context.inst, context.actor)
      return { ok: true }
    }),
    saveSchedule: full
      .input(
        z.object({
          every: z
            .literal(Object.keys(backup.EVERY).map(Number) as backup.Schedule['every'][])
            .optional(),
          keep: z.number().int().min(1).max(365).optional(),
        }),
      )
      // Only what changed: a tab open since before another tab's change does not undo it.
      .handler(({ input, context }) => {
        const s = { ...backup.schedule(context.inst), ...input }
        backup.saveSchedule(context.inst, context.actor, s)
        return s
      }),
    now: full.input(z.object({ wait: z.string().optional() })).handler(({ input, context }) =>
      longWork(context.inst, input.wait, async () => {
        const { joined, ...b } = await backup.backUp(context.inst)
        if (!joined)
          context.inst.audit.add(context.actor, 'backup.create', `Backed up to S3: ${b.name}`)
        return b
      }),
    ),
    // Restore from Settings: checked now, put in place when the server starts again (see stageRestore).
    restore: full
      .input(
        z.object({
          name: z.string().max(300),
          /** A file from this device, by the id its pieces were sent under (api/media). */
          sent: z.string().regex(media.PIECES_ID).optional(),
          password: z.string().optional(),
          wait: z.string().optional(),
        }),
      )
      .handler(({ input: { name, sent, password, wait }, context: { inst, actor } }) =>
        longWork(inst, wait, async () => {
          if (!inst.restart)
            throw new UserError('This server can’t restart itself. Use the command.')
          const file = sent && media.sentPieces(inst, sent)
          await stageRestore(inst, { name, file, password }, inst.migrationIds, actor)
          inst.audit.add(actor, 'backup.restore', `Started restoring ${name}. Wingpost restarts.`)
          setTimeout(() => inst.restart?.(), 500)
          return { ok: true }
        }),
      ),
  },

  push: {
    /** Notifications also go to another app, such as ntfy. Its address is never told. */
    hook: full.handler(({ context }) => hook.status(context.inst)),
    saveHook: full
      .input(hook.saveInput)
      .handler(({ input, context }) => hook.save(context.inst, context.actor, input)),
    changeHook: full
      .input(z.object({ hears: z.enum(HEARS) }))
      .handler(({ input, context }) => hook.change(context.inst, context.actor, input)),
    removeHook: full.handler(({ context }) => hook.remove(context.inst, context.actor)),
    publicKey: read.handler(({ context }) => ({ key: push.publicKey(context.inst) })),
    subscribe: read
      .input(
        z.object({
          endpoint: z.string().url(),
          keys: z.object({ p256dh: z.string(), auth: z.string() }),
          hears: z.enum(HEARS).optional(),
        }),
      )
      .handler(({ input, context }) => {
        const change = push.subscribe(context.inst, input, context.actor.id)
        if (change) context.inst.audit.add(context.actor, 'settings.notifications', change)
        return { ok: true }
      }),
    unsubscribe: read.input(z.object({ endpoint: z.string() })).handler(({ input, context }) => {
      if (push.unsubscribe(context.inst, input.endpoint))
        context.inst.audit.add(context.actor, 'settings.notifications', 'Turned off notifications')
      return { ok: true }
    }),
    test: read.handler(async ({ context }) => {
      // Only to this session's devices: a test never buzzes someone else's phone.
      const sent = await push.notify(
        context.inst,
        { title: BRAND.name, body: 'Notifications are on.' },
        { only: context.actor.id },
      )
      if (!sent)
        throw new UserError(
          'The test did not reach this device. Turn notifications off and on again.',
        )
      return { ok: true }
    }),
  },
}

/** Every procedure the web app and the API answer: sign-in from core, the scheduler from here. */
export const router = { ...coreRouter, ...appRouter }
export type AppRouter = typeof router
