import { createBackup } from '../core/backup'
import type { AppModule, Instance } from '../core/instance'
import { shift } from '../core/time'
import { appMigrations } from './migrations'
import * as analytics from './services/analytics'
import * as inbox from './services/inbox'
import { markFailed, publishPost } from './services/publisher'
import * as push from './services/push'
import { general } from './services/settings'
import { addDays, fromZoned, zoned } from './time'

const INBOX_EVERY = 5 * 60_000
const METRICS_EVERY = 60 * 60_000

function ensureRecurring(inst: Instance, kind: string, runAt: Date) {
  if (!inst.jobs.open(kind)) inst.jobs.enqueue(kind, {}, { runAt, maxAttempts: 1 })
}

function nextNightly(inst: Instance): Date {
  const zone = general(inst).timezone
  const today = zoned(inst.now(), zone).date
  const at = fromZoned(today, '03:00', zone)
  return at > inst.now() ? at : fromZoned(addDays(today, 1), '03:00', zone)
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
    inst.jobs.handle('backup.auto', async () => {
      try {
        inst.audit.prune()
        if (inst.settings.get('autoBackup', true)) {
          const b = await createBackup(inst, 'auto')
          inst.audit.add(null, 'backup.create', `Made the nightly backup: ${b.name}`)
        }
      } finally {
        inst.jobs.enqueue('backup.auto', {}, { runAt: nextNightly(inst), maxAttempts: 1 })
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
  ensureRecurring(inst, 'backup.auto', nextNightly(inst))
}
