// Someone who posts for many clients: a list to pick from takes the place of a button for each.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import type { Page } from 'playwright'

import { browser, errors, gone, login, openBrowser, s, see, shot, track } from './browser'
import { type Client, connectAll, serverDb, signIn } from './harness'

openBrowser()

let c: Client, page: Page, phone: Page
const CLIENTS = 14
const client = (n: number) => `Client ${n}`

beforeAll(async () => {
  c = await signIn(s, 'full', 'Setup')
  await c.ok('settings.finishSetup')
  await connectAll(c)
  using db = serverDb(s)
  // One Bluesky account for each client, as if each had signed in.
  const copy = (table: string, at: string, id: string, as: Record<string, unknown>) => {
    const row = db.query(`select * from ${table} where ${at} = ?`).get(id) as Record<string, any>
    const next = { ...row, ...as }
    const cols = Object.keys(next)
    db.query(`insert into ${table} (${cols.join()}) values (${cols.map(() => '?').join()})`).run(
      ...Object.values(next),
    )
  }
  for (let n = 1; n <= CLIENTS; n++) {
    const id = `bluesky-${n + 1}`
    copy('channels', 'id', 'bluesky', {
      id,
      account_id: `did:plc:${n}`,
      account_name: client(n),
      account_handle: `@client${n}.example`,
    })
    copy('secrets', 'name', 'channel:bluesky:keys', { name: `channel:${id}:keys` })
    copy('secrets', 'name', 'channel:bluesky:token', { name: `channel:${id}:token` })
  }
  db.query(
    `insert into inbox (id, channel_id, remote_id, thread_key, author_name, author_handle, text, reply_ref, created_at)
     values ('i1', 'bluesky-4', 'r1', 'bluesky-4:r1', 'Ann', '@ann', 'Do you open on Sunday?', 'r1', ?)`,
  ).run(Date.now())
  await c.ok('groups.save', { name: 'Bakeries', channels: ['bluesky-3', 'bluesky-4'] })
  page = track(await browser.newPage({ viewport: { width: 1280, height: 860 } }))
  await login(page, 'full', 'Desk')
  phone = track(
    await browser.newPage({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    }),
  )
  await login(phone, 'full', 'Phone')
})
afterAll(() => {
  expect(errors).toEqual([])
})

describe('with more accounts than fit a button each', () => {
  test('Analytics shows one of them, or a group, picked from a list', async () => {
    for (const p of [page, phone]) {
      await p.goto(`${s.base}/analytics`)
      const pick = p.getByLabel('Channels', { exact: true })
      await see(pick)
      expect(await p.locator('.an-chs').count()).toBe(0)
      await pick.selectOption({ label: 'Bakeries' })
      await see(p.getByText('No published posts on these channels in this range.'))
      await pick.selectOption({ label: 'Bluesky (@client3.example)' })
      await see(p.getByText('No published posts on this channel in this range.'))
      await pick.selectOption({ label: 'All channels' })
      await see(p.getByText('No published posts in this range.'))
      await shot(p, p === page ? 'many-analytics' : 'many-analytics-phone')
    }
    // On paper the first line says which ones.
    await page.emulateMedia({ media: 'print' })
    await gone(page.getByLabel('Channels', { exact: true }))
    await page.emulateMedia({ media: null })
  })

  test('the Inbox says in that list who has replies', async () => {
    for (const p of [page, phone]) {
      await p.goto(`${s.base}/inbox`)
      const pick = p.getByLabel('Channels', { exact: true })
      await see(p.locator('.th'), 'Do you open on Sunday?')
      await pick.selectOption({ label: 'Bluesky (@client2.example)' })
      await gone(p.locator('.th'))
      await pick.selectOption({ label: 'Bluesky (@client3.example) (1)' })
      await see(p.locator('.th'), 'Do you open on Sunday?')
      await shot(p, p === page ? 'many-inbox' : 'many-inbox-phone')
      await pick.selectOption({ label: 'Bakeries (1)' })
      await see(p.locator('.th'), 'Do you open on Sunday?')
    }
  })

  test('Settings finds an account by its name', async () => {
    for (const p of [page, phone]) {
      await p.goto(`${s.base}/settings/channels`)
      const rows = p.locator('.chan-list .prow')
      await see(rows)
      expect(await rows.count()).toBe(CLIENTS + 3)
      const find = p.getByLabel('Find accounts')
      await find.fill('client 12')
      await gone(rows.filter({ hasText: 'My Page' }))
      expect(await rows.allInnerTexts()).toEqual([expect.stringContaining('@client12.example')])
      await shot(p, p === page ? 'many-channels' : 'many-channels-phone')
      await find.fill('nobody')
      await see(p.getByText('No account has these words.'))
    }
  })
})
