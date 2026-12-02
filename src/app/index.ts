import * as backup from '../core/backup'
import { errMsg } from '../core/errors'
import type { AppModule } from '../core/instance'
import { appMigrations } from './migrations'
import { renewSignIns } from './services/background'
import * as inbox from './services/inbox'
import * as media from './services/media'
import { markFailed, publishPost, putBackPublishing } from './services/publisher'
import * as push from './services/push'
import { queuePaused, setQueuePaused } from './services/settings'

const MINUTE = 60_000
const HOUR = 60 * MINUTE

export const wingpostApp: AppModule = {
  migrations: appMigrations,
  // What agents may do is access, like sign-ins: an older backup never unblocks a tool.
  keep: ['mcpEnabled', 'mcpDisabledTools'],
  setup(inst) {
    // The backup has posts as they were then: one that went out since would go out again.
    if (inst.restored) {
      setQueuePaused(inst, true)
      inst.audit.add(
        null,
        'queue.pause',
        'Paused the queue after the restore. Check what already went out, then resume it.',
      )
    }
    inst.jobs.handle('post.publish', (p: { postId: string }, job) =>
      publishPost(inst, p.postId, job),
    )
    // While the queue is paused, posts wait; they go out as soon as it is resumed.
    inst.jobs.hold('post.publish', () => queuePaused(inst))
    inst.jobs.every('inbox.sync', 5 * MINUTE, 10_000, async () => {
      const { added } = await inbox.sync(inst, { due: true })
      // Each one replaces the last on the phone, so it says how many wait in all.
      const unread = added ? inbox.unreadCount(inst) : 0
      if (unread)
        await push.notify(inst, {
          title: 'New replies',
          body: `${unread} unread ${unread === 1 ? 'conversation' : 'conversations'} in your inbox`,
          url: inst.url('inbox'),
          badge: unread,
          tag: 'inbox',
        })
    })
    inst.jobs.every('channels.renew', 24 * HOUR, MINUTE, () => renewSignIns(inst))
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
        if (!error)
          await push
            .notify(inst, {
              title: 'A backup failed',
              body: errMsg(e).slice(0, 160),
              url: inst.url('settings/backup'),
              tag: 'backup-failed',
            })
            .catch(() => {})
        throw e // so the server log has it
      }
    })
    inst.jobs.onStart = () => {
      putBackPublishing(inst)
      void media.measureOld(inst).catch((e) => inst.log.error('Could not measure older files', e))
    }
    inst.jobs.onFailed = (job, error) => {
      if (job.kind !== 'post.publish') return
      const { postId } = job.payload as { postId: string }
      markFailed(inst, postId, error)
      push
        .notify(inst, {
          title: 'A post failed',
          body: error.split('\n')[0].slice(0, 160),
          url: inst.url(`?post=${postId}`),
          tag: `fail-${postId}`,
        })
        .catch(() => {})
    }
  },
}
