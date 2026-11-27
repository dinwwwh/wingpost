import * as backup from '../core/backup'
import type { AppModule, Instance } from '../core/instance'
import { shift } from '../core/time'
import { appMigrations } from './migrations'
import * as analytics from './services/analytics'
import * as inbox from './services/inbox'
import { markFailed, publishPost } from './services/publisher'
import * as push from './services/push'

const INBOX_EVERY = 5 * 60_000
const HOUR = 60 * 60_000
const METRICS_EVERY = HOUR

function ensureRecurring(inst: Instance, kind: string, runAt: Date) {
  if (!inst.jobs.open(kind)) inst.jobs.enqueue(kind, {}, { runAt, maxAttempts: 1 })
}

export const wingpostApp: AppModule = {
  migrations: appMigrations,
  setup(inst) {
    inst.jobs.handle('post.publish', (p: { postId: string }, job) =>
      publishPost(inst, p.postId, job.attempts),
    )
    inst.jobs.handle('metrics.sync', async (p: { postId?: string }) => {
      await analytics.syncMetrics(inst, p.postId)
      if (!p.postId)
        inst.jobs.enqueue(
          'metrics.sync',
          {},
          { runAt: shift(inst.now(), METRICS_EVERY), maxAttempts: 1 },
        )
    })
    inst.jobs.handle('inbox.sync', async () => {
      try {
        const added = await inbox.sync(inst, { due: true })
        if (added) {
          const unread = inbox.unreadCount(inst)
          await push.notify(inst, {
            title: 'New replies',
            body: `${added} new ${added === 1 ? 'reply' : 'replies'} in your inbox`,
            url: inst.url('inbox'),
            badge: unread,
            tag: 'inbox',
          })
        }
      } finally {
        inst.jobs.enqueue(
          'inbox.sync',
          {},
          { runAt: shift(inst.now(), INBOX_EVERY), maxAttempts: 1 },
        )
      }
    })
    // Checks every hour; backs up once the last good backup is older than the schedule says.
    // A failed backup is tried again the next hour, and the owner is told once.
    inst.jobs.handle('backup.auto', async () => {
      try {
        inst.audit.prune()
        const plan = backup.schedule(inst)
        const { last, error } = backup.status(inst)
        const due =
          !last || inst.now().getTime() - last.at.getTime() >= plan.every * HOUR - HOUR / 2
        if (backup.storage(inst) && plan.every && due) {
          try {
            const b = await backup.backUp(inst)
            inst.audit.add(null, 'backup.create', `Made the automatic backup: ${b.name}`)
          } catch (e) {
            if (!error)
              await push
                .notify(inst, {
                  title: 'A backup failed',
                  body: (e as Error).message.slice(0, 160),
                  url: inst.url('settings/backup'),
                  tag: 'backup-failed',
                })
                .catch(() => {})
          }
        }
      } finally {
        inst.jobs.enqueue('backup.auto', {}, { runAt: shift(inst.now(), HOUR), maxAttempts: 1 })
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

/** Starts recurring work. Called by `serve`, not by one-off CLI commands. */
export function startRecurring(inst: Instance) {
  ensureRecurring(inst, 'inbox.sync', shift(inst.now(), 10_000))
  ensureRecurring(inst, 'metrics.sync', shift(inst.now(), 60_000))
  ensureRecurring(inst, 'backup.auto', shift(inst.now(), 5 * 60_000))
}
