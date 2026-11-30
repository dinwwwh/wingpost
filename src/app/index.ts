import * as backup from '../core/backup'
import { errMsg } from '../core/errors'
import type { AppModule } from '../core/instance'
import { appMigrations } from './migrations'
import { platform } from './platforms'
import { rest } from './services/background'
import * as channels from './services/channels'
import * as inbox from './services/inbox'
import { markFailed, publishPost } from './services/publisher'
import * as push from './services/push'
import { queuePaused } from './services/settings'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

export const wingpostApp: AppModule = {
  migrations: appMigrations,
  setup(inst) {
    inst.jobs.handle('post.publish', (p: { postId: string }, job) =>
      publishPost(inst, p.postId, job),
    )
    // While the queue is paused, posts wait; they go out as soon as it is resumed.
    inst.jobs.hold('post.publish', () => queuePaused(inst))
    inst.jobs.every('inbox.sync', 5 * MINUTE, 10_000, async () => {
      const added = await inbox.sync(inst, { due: true })
      if (added)
        await push.notify(inst, {
          title: 'New replies',
          body: `${added} new ${added === 1 ? 'reply' : 'replies'} in your inbox`,
          url: inst.url('inbox'),
          badge: inbox.unreadCount(inst),
          tag: 'inbox',
        })
    })
    // A sign-in that runs out when unused stays alive while nothing is posted.
    inst.jobs.every('channels.renew', DAY, MINUTE, async () => {
      for (const r of channels.all(inst)) {
        const p = platform(r.platform)
        if (!p.renew || !r.enabled || r.status === 'expired') continue
        await p.renew(channels.ctxOf(inst, r)).catch((e) => rest(inst, r.id, e))
      }
    })
    // Checks every hour; backs up once the last good backup is older than the schedule says.
    // A failed backup is tried again the next hour, and the owner is told once.
    inst.jobs.every('backup.auto', HOUR, 5 * MINUTE, async () => {
      const next = backup.nextAt(inst)
      if (!next || next.getTime() - inst.now().getTime() > HOUR / 2) return
      const { error } = backup.status(inst)
      try {
        const b = await backup.backUp(inst)
        inst.audit.add(null, 'backup.create', `Made the automatic backup: ${b.name}`)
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
      }
    })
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
