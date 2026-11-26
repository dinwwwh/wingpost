import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { runCli, signIn, startServer, tmp } from './harness'

const ROOT = resolve(import.meta.dir, '..')
const sql = (f: string) => readFileSync(join(ROOT, f), 'utf8')

/** A data folder as the first release left it: only the first core and app migrations. */
function firstReleaseFolder() {
  const dir = tmp('wp-old')
  const db = new Database(join(dir, 'wingpost.sqlite'))
  db.exec(sql('src/core/drizzle/0000_init.sql'))
  db.exec(sql('src/app/drizzle/0000_init.sql'))
  db.exec('CREATE TABLE _migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)')
  db.exec("INSERT INTO _migrations VALUES ('core:0000_init', 1), ('app:0000_init', 1)")
  db.exec(`INSERT INTO posts (id, status, text, created_at, updated_at)
           VALUES ('p1', 'published', 'Old post', 1, 1)`)
  db.exec(
    `INSERT INTO post_targets (post_id, channel_id, status) VALUES ('p1', 'bluesky', 'published')`,
  )
  db.exec(
    `INSERT INTO metrics (post_id, channel_id, likes, fetched_at) VALUES ('p1', 'bluesky', 7, 1)`,
  )
  // Left behind by a deleted post: there was no foreign key on metrics then.
  db.exec(`INSERT INTO metrics (post_id, channel_id, likes, fetched_at) VALUES ('gone', 'x', 1, 1)`)
  db.close()
  return dir
}

describe('upgrades', () => {
  test('an old data folder upgrades in place, keeps its data and a copy from before', async () => {
    const dir = firstReleaseFolder()
    const s = await startServer({ dataDir: dir })
    const c = await signIn(s)
    const p = await c.ok('posts.get', { id: 'p1' })
    expect(p.text).toBe('Old post')
    // Times stored as epoch ms come back as the same instant.
    expect(p.createdAt).toEqual(new Date(1))
    await s.stop()

    expect(readdirSync(join(dir, 'backups')).some((f) => f.startsWith('pre-migrate-'))).toBe(true)
    const db = new Database(join(dir, 'wingpost.sqlite'))
    db.exec('PRAGMA foreign_keys = ON')
    const ids = db
      .query<{ id: string }, []>('SELECT id FROM _migrations')
      .all()
      .map((r) => r.id)
    expect(ids).toContain('app:0002_metrics_post_fk')
    // The orphan is gone, the real row stayed, and deleting a post now removes its metrics.
    expect(db.query('SELECT post_id, likes FROM metrics').all()).toEqual([
      { post_id: 'p1', likes: 7 },
    ])
    db.exec("DELETE FROM posts WHERE id = 'p1'")
    expect(db.query('SELECT count(*) AS n FROM metrics').get()).toEqual({ n: 0 })
    expect(db.query('PRAGMA foreign_key_check').all()).toEqual([])
    db.close()
  })

  test('a data folder from a newer Wingpost is refused, unchanged', async () => {
    const dir = tmp('wp-new')
    expect((await runCli(dir, 'migrate')).code).toBe(0)
    const file = join(dir, 'wingpost.sqlite')
    const db = new Database(file)
    db.exec("INSERT INTO _migrations VALUES ('app:9999_future', 1)")
    const rows = () => db.query('SELECT id FROM _migrations ORDER BY id').all()
    const before = rows()

    const r = await runCli(dir, 'migrate')
    expect(r.code).toBe(1)
    expect(r.out + r.err).toContain('upgraded by a newer Wingpost (app:9999_future)')
    expect(rows()).toEqual(before)
    db.close()
  })
})
