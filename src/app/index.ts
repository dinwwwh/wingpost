import * as backup from '../core/backup'
import { errMsg } from '../core/errors'
import type { AppModule } from '../core/instance'
import { appMigrations } from './migrations'
import * as analytics from './services/analytics'
import * as inbox from './services/inbox'
import { markFailed, publishPost } from './services/publisher'
import * as push from './services/push'

const MINUTE = 60_000
const HOUR = 60 * MINUTE

export const wingpostApp: AppModule = {
  migrations: appMigrations,
  setup(inst) {
    inst.jobs.handle('post.publish', (p: { postId: string }, job) =>
      publishPost(inst, p.postId, job.attempts),
    )
    // Numbers for one post, half an hour after it goes out.
    inst.jobs.handle('metrics.post', (p: { postId: string }) =>
      analytics.syncMetrics(inst, { post: p.postId }),
    )
    inst.jobs.every('metrics.sync', HOUR, MINUTE, () => analytics.syncMetrics(inst, { due: true }))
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
    // Checks every hour; backs up once the last good backup is older than the schedule says.
    // A failed backup is tried again the next hour, and the owner is told once.
    inst.jobs.every('backup.auto', HOUR, 5 * MINUTE, async () => {
      const plan = backup.schedule(inst)
      const { last, error } = backup.status(inst)
      const due = !last || inst.now().getTime() - last.at.getTime() >= plan.every * HOUR - HOUR / 2
      if (!backup.storage(inst) || !plan.every || !due) return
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
    inst.jobs.onFinal = (job, error) => {
      if (job.kind !== 'post.publish' || !error) return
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
