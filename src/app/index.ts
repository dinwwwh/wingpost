import * as backup from '../core/backup'
import { errMsg } from '../core/errors'
import type { AppModule } from '../core/instance'
import { tryNewest } from '../core/tried'
import { andList } from '../core/words'
import { appMigrations } from './migrations'
import { cut } from './platforms/count'
import { lastLook } from './services/analytics'
import { tellGot } from './services/ask-for-files'
import { renewSignIns, tellOut, watchDisk } from './services/background'
import { remindAgain, type Waiting } from './services/by-hand'
import { draftsDue } from './services/drafts-due'
import { sendEarly } from './services/early'
import * as feeds from './services/feeds'
import * as followedFolders from './services/followed-folders'
import * as followedSheets from './services/followed-sheets'
import { countDaily } from './services/followers'
import * as inbox from './services/inbox'
import { dropLent } from './services/lend'
import { lookAtLikes } from './services/liked-comment'
import { lookAgain } from './services/look-again'
import { lookAhead } from './services/look-ahead'
import { afterRestore } from './services/lost'
import * as media from './services/media'
import * as older from './services/older-articles'
import { askLink, lookWhetherItStays } from './services/once-out'
import * as otherCalendars from './services/other-calendars'
import { pin, pinFailed } from './services/pin'
import { row as postRow } from './services/post-rules'
import {
  failedOn,
  markFailed,
  publishPost,
  putBackPublishing,
  tellHeld,
} from './services/publisher'
import * as push from './services/push'
import { removeDue } from './services/remove-later'
import { repeatDue } from './services/repeat'
import { repost, repostFailed, type ToRepost } from './services/repost'
import { queuePaused, setQueuePaused } from './services/settings'
import * as takedown from './services/takedown'
import { lookHowItDoes } from './services/takes-off'
import * as updates from './services/updates'
import { tellWeek } from './services/week'
import { answerFailed, answerWord } from './services/word-answer'

const MINUTE = 60_000
const HOUR = 60 * MINUTE

export const wingpostApp: AppModule = {
  migrations: appMigrations,
  // What agents may do is access, like sign-ins: an older backup never unblocks a tool, or
  // shows an app more channels. Nor does it open a link again that was stopped since.
  keep: [
    'mcpEnabled',
    'mcpDisabledTools',
    'mcpGroups',
    'calendarLink',
    'sharedReports',
    'filesLink',
  ],
  setup(inst) {
    if (inst.restored) {
      setQueuePaused(inst, true)
      afterRestore(inst)
      inst.audit.add(
        null,
        'queue.pause',
        inst.replaced
          ? 'Paused the queue after the restore. Posts that went out since the backup are marked as published, so none goes out twice.'
          : 'Paused the queue after the restore. Once you resume it, posts due since the backup are looked for first, so none goes out twice.',
      )
    }
    inst.jobs.handle('post.publish', (p: { postId: string }, job) =>
      publishPost(inst, p.postId, job),
    )
    inst.jobs.handle('post.look', (p: Parameters<typeof lookAgain>[1]) => lookAgain(inst, p))
    inst.jobs.handle('post.takedown', (p: { postId: string }, job) =>
      takedown.run(inst, p.postId, job),
    )
    inst.jobs.handle('post.repeat', async (p: { postId: string; at: number }) =>
      repeatDue(inst, p.postId, new Date(p.at)),
    )
    inst.jobs.handle('post.repost', (p: ToRepost) => repost(inst, p))
    inst.jobs.handle('post.liked', (p: ToRepost) => lookAtLikes(inst, p))
    inst.jobs.handle('post.pin', (p: ToRepost) => pin(inst, p))
    inst.jobs.handle('post.takes-off', (p: ToRepost) => lookHowItDoes(inst, p))
    inst.jobs.handle('post.stays', (p: ToRepost) => lookWhetherItStays(inst, p))
    inst.jobs.handle('post.link', (p: ToRepost, job) => askLink(inst, p, job))
    inst.jobs.handle('inbox.hide', (p: { id: string }) => inbox.hideForMe(inst, p.id))
    inst.jobs.handle('inbox.answer', (p: { id: string }) => answerWord(inst, p.id))
    inst.jobs.handle('files.got', async () => tellGot(inst))
    inst.jobs.handle('lent.drop', (p: { as: string }) => dropLent(inst, p.as))
    inst.jobs.handle('story.numbers', (p: ToRepost) => lastLook(inst, p))
    inst.jobs.handle('channels.out', () => tellOut(inst))
    // A slow phone service keeps no post waiting.
    inst.jobs.handle('by-hand.again', (p: Waiting) => remindAgain(inst, p))
    inst.jobs.handle('push.again', (p: Parameters<typeof push.again>[1], job) =>
      inst.jobs.aside(job.id, push.again(inst, p)),
    )
    // While the queue is paused, posts wait; they go out as soon as it is resumed.
    for (const kind of ['post.publish', 'post.repost', 'post.liked'])
      inst.jobs.hold(kind, () => queuePaused(inst))
    inst.jobs.every('inbox.sync', 5 * MINUTE, 10_000, async () => {
      await inbox.sync(inst, { due: true })
    })
    inst.jobs.handle('feeds.older', (p: Parameters<typeof older.makeNext>[1]) =>
      older.makeNext(inst, p),
    )
    inst.jobs.every('feeds', 30 * MINUTE, 2 * MINUTE, () => feeds.check(inst, 'blogs'))
    inst.jobs.every('feeds.own', 10 * MINUTE, 3 * MINUTE, () => feeds.check(inst, 'channels'))
    inst.jobs.every('sheets', 10 * MINUTE, 4 * MINUTE, () => followedSheets.check(inst))
    inst.jobs.every('folders', 15 * MINUTE, 5 * MINUTE, () => followedFolders.check(inst))
    inst.jobs.every('calendars', 6 * HOUR, 7 * MINUTE, () => otherCalendars.refresh(inst))
    inst.jobs.every('queue.held', 5 * MINUTE, MINUTE, () => tellHeld(inst))
    inst.jobs.every('posts.ahead', HOUR, 4 * MINUTE, () => lookAhead(inst))
    inst.jobs.every('posts.drafts', HOUR, 5 * MINUTE, () => draftsDue(inst))
    inst.jobs.every('posts.remove', 5 * MINUTE, 3 * MINUTE, () => removeDue(inst))
    inst.jobs.every('posts.early', 5 * MINUTE, 2 * MINUTE, () => sendEarly(inst))
    inst.jobs.every('channels.renew', 24 * HOUR, MINUTE, () => renewSignIns(inst))
    inst.jobs.every('week', HOUR, 6 * MINUTE, () => tellWeek(inst))
    inst.jobs.every('followers', 6 * HOUR, 8 * MINUTE, () => countDaily(inst))
    inst.jobs.every('disk', HOUR, 3 * MINUTE, () => watchDisk(inst))
    inst.jobs.every('updates', 24 * HOUR, 10 * MINUTE, () => updates.check(inst))
    // Checks every hour; backs up once the last good backup is older than the schedule says.
    // A failed backup is tried again the next hour, and the owner is told once.
    inst.jobs.every('backup.auto', HOUR, 5 * MINUTE, async () => {
      const next = backup.nextAt(inst)
      if (!next || next.getTime() - inst.now().getTime() > HOUR / 2) return
      const { error } = backup.status(inst)
      try {
        const b = await backup.backUp(inst)
        if (!b.joined) inst.audit.add(null, 'backup.create', `Made the automatic backup: ${b.name}`)
      } catch (e) {
        // Told at first, then once a week: nobody should find out on the day they need one.
        const weeks = (t: Date) => Math.floor((+t - +(error?.since ?? t)) / (7 * 24 * HOUR))
        const failing = weeks(inst.now())
        if (!error || failing > weeks(error.at))
          await push
            .notify(inst, {
              title: failing
                ? `Backups have failed for ${failing === 1 ? 'a week' : `${failing} weeks`}`
                : 'A backup failed',
              body: cut(errMsg(e), 160),
              url: inst.url('settings/backup'),
              tag: 'backup-failed',
            })
            .catch(() => {})
        throw e // so the server log has it
      }
    })
    inst.jobs.every('backup.try', HOUR, 15 * MINUTE, async () => {
      const t = await tryNewest(inst)
      if (!t?.error) return
      // Storage that is away for a moment is not worth a word: told when it fails the day after too.
      if (t.fails === 2)
        await push
          .notify(inst, {
            title: 'Your newest backup failed its test',
            body: cut(t.error, 160),
            url: inst.url('settings/backup'),
            tag: 'backup-failed',
          })
          .catch(() => {})
      throw new Error(t.error)
    })
    inst.jobs.onStart = () => {
      putBackPublishing(inst)
      takedown.resume(inst)
      media.dropOrphans(inst)
      void media.measureOld(inst).catch((e) => inst.log.error('Could not measure older files', e))
    }
    inst.onDiskFull = () =>
      void push
        .notify(inst, {
          title: 'The disk is full',
          body: 'Nothing is published until there is room. Free some space on the server: what is due then goes out by itself.',
          url: inst.url(''),
          tag: 'disk-full',
        })
        .catch((e) => inst.log.warn('push failed', errMsg(e)))
    // Posts that fail together (missed while the server was off) make one notification.
    const failed = new Map<string, string>()
    const tellFailed = async () => {
      // One deleted since is nothing to tell of.
      const all = [...failed].filter(([id]) => postRow(inst, id))
      failed.clear()
      if (!all.length) return
      const [postId, error] = all.at(-1)!
      const lines = error.split('\n').filter(Boolean)
      const { post, names } = failedOn(inst, postId)
      const one = all.length === 1
      await push.notify(inst, {
        title: one ? 'A post failed' : `${all.length} posts failed`,
        body: cut(
          `${post}: ` +
            (names.length && lines.length > 1 ? `Failed on ${andList(names)}. ` : '') +
            lines[0],
          200,
        ),
        url: inst.url(one ? `?post=${postId}` : 'queue?filter=failed'),
        tag: one ? `fail-${postId}` : 'failed',
      })
    }
    inst.jobs.onFailed = (job, error) => {
      if (job.kind === 'post.repost') return repostFailed(inst, job.payload as ToRepost, error)
      if (job.kind === 'post.pin') return pinFailed(inst, job.payload as ToRepost, error)
      if (job.kind === 'inbox.hide')
        return inbox.hideFailed(inst, (job.payload as { id: string }).id, error)
      if (job.kind === 'inbox.answer')
        return answerFailed(inst, (job.payload as { id: string }).id, error)
      if (job.kind !== 'post.publish') return
      const { postId } = job.payload as { postId: string }
      markFailed(inst, postId, error)
      if (!failed.size) setTimeout(() => void tellFailed().catch(() => {}), 1000)
      failed.set(postId, error)
    }
  },
}
