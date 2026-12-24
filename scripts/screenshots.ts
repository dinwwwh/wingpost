// Takes the README screenshots from the real app with demo data (platform APIs mocked).
//   bun scripts/screenshots.ts        -> docs/images/*.png
// Run it after a UI change so the README never shows an old screen.
import { Database } from 'bun:sqlite'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { chromium, type Page } from 'playwright'

import {
  connectAll,
  connectInstagram,
  connectLinkedIn,
  connectMastodon,
  connectTelegram,
  connectThreads,
  mcpClient,
  signIn,
  startServer,
  upload,
} from '../tests/harness'
import { startS3, startUpstream } from '../tests/upstream'

const out = join(import.meta.dir, '..', 'docs', 'images')
mkdirSync(out, { recursive: true })

const up = startUpstream()
const s3 = startS3()
const s = await startServer({ upstream: up.url })
const browser = await chromium.launch()
try {
  // The studio's logo, as every account's profile picture.
  const logo = await browser.newPage({ viewport: { width: 96, height: 96 } })
  await logo.setContent(
    `<body style="margin:0;height:100vh;display:grid;place-items:center;background:#1c1917;color:#f5efe6;font:700 52px Georgia,serif">N</body>`,
  )
  up.state.avatar = new Blob([new Uint8Array(await logo.screenshot())])
  await logo.close()
  const c = await signIn(s, 'full', 'Demo')
  await connectAll(c)
  await connectMastodon(c)
  await connectThreads(c)
  await connectInstagram(c)
  await connectLinkedIn(c)
  await connectTelegram(c)
  await c.ok('settings.finishSetup')
  // Groups of channels, one click in the composer.
  await c.ok('groups.save', {
    name: 'Brand',
    channels: ['x', 'linkedin', 'facebook', 'instagram', 'threads'],
  })
  await c.ok('groups.save', { name: 'Community', channels: ['bluesky', 'mastodon', 'telegram'] })
  await c.ok('settings.saveGeneral', { workspaceName: 'Northwind Studio' })
  await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
  const claude = await c.ok('tokens.create', { name: 'Claude Desktop', scope: 'write' })
  await c.ok('tokens.create', { name: 'Research agent', scope: 'read' })
  await c.ok('backup.saveStorage', {
    endpoint: s3.endpoint,
    bucket: s3.bucket,
    region: '',
    prefix: 'wingpost/',
    accessKeyId: s3.accessKeyId,
    secretAccessKey: 'demo-secret',
    password: 'a demo password',
  })

  // Two cover images, drawn in the browser.
  const art = await browser.newPage({ viewport: { width: 1200, height: 675 } })
  const cover = async (name: string, css: string) => {
    await art.setContent(`<body style="margin:0;height:100vh;background:${css}"></body>`)
    const alt = name.replace(/\.png$/, '').replace(/-/g, ' ')
    return upload(c, new Uint8Array(await art.screenshot()), name, alt)
  }
  const launch = await cover('launch-cover.png', 'linear-gradient(135deg,#C2410C,#1c1917)')
  const studio = await cover('studio-desk.png', 'linear-gradient(160deg,#f5efe6,#d6c7b0)')
  await art.close()

  // Published posts: metrics and replies for Inbox and Analytics.
  const published = []
  for (const [text, media] of [
    ['We just shipped dark mode. Try it and tell us what you think.', launch],
    ['Three things we learned running a tiny studio for a year.', studio],
    ['Our new colors, explained in one thread.', launch],
    ['Hiring: a part-time community lead.', studio],
    ['What would you like us to build next?', launch],
    ['Studio tour, in twelve photos.', studio],
  ] as const) {
    const p = await c.ok('posts.save', {
      channels: ['x', 'bluesky', 'facebook', 'instagram', 'mastodon', 'threads', 'linkedin'],
      text,
      media: [{ id: media.id }],
      action: 'now',
    })
    published.push(p)
  }
  await Bun.sleep(2000)
  const first = await c.ok('posts.get', { id: published[0].id })
  const remote = (ch: string) => first.targets.find((t: any) => t.channelId === ch).remoteId
  const now = Date.now()
  const at = (min: number) => new Date(now - min * 60_000).toISOString()
  up.state.xMentions = [
    {
      id: '901',
      text: 'Finally! Dark mode looks great on my phone.',
      author_id: '7',
      conversation_id: remote('x'),
      created_at: at(12),
    },
  ]
  up.state.bskyNotifications = [
    ['ann', 'Ann', 'Is it on the web app too, or only mobile?', 40],
    ['jo', 'Jo Park', 'Love the warm colors. Nice work!', 95],
  ].map(([id, name, text, min], i) => ({
    uri: `at://did:plc:${id}/app.bsky.feed.post/r${i}`,
    cid: `rc${i}`,
    reason: 'reply',
    indexedAt: at(min as number),
    author: { did: `did:plc:${id}`, handle: `${id}.bsky.social`, displayName: name },
    record: {
      text,
      createdAt: at(min as number),
      reply: {
        root: { uri: remote('bluesky'), cid: 'cid1' },
        parent: { uri: remote('bluesky'), cid: 'cid1' },
      },
    },
  }))
  up.state.mastoNotifications = [
    {
      id: 'n1',
      type: 'mention',
      created_at: at(25),
      account: { id: '9', username: 'sam', acct: 'sam@social.example', display_name: 'Sam Rivera' },
      status: {
        id: 's1',
        in_reply_to_id: remote('mastodon'),
        content: '<p>Dark mode at last. The contrast is just right.</p>',
        visibility: 'public',
      },
    },
  ]
  up.state.igComments[remote('instagram')] = [
    { id: 'ic1', text: 'That orange is perfect.', username: 'lena.designs', timestamp: at(8) },
  ]
  await c.ok('inbox.sync')
  const [newest] = (await c.ok('inbox.threads', {})).threads
  await mcpClient(s.base, claude.token)('tools/call', {
    name: 'draft_reply',
    arguments: {
      thread_key: newest.key,
      last_read: newest.latest,
      text: 'Thank you! It took us eleven tries to get it right.',
    },
  })
  await c.ok('analytics.report', { days: 7 }) // looking fetches the numbers
  // Spread the posts over the last week with different reach, so Analytics has a shape.
  // (The mocked platforms give every post the same numbers.)
  const db = new Database(join(s.dataDir, 'wingpost.sqlite'))
  published.slice(1).forEach((p, i) => {
    const t = now - (i + 1) * 86_400_000 - 3 * 3_600_000
    db.query('UPDATE posts SET published_at = ?, created_at = ? WHERE id = ?').run(t, t, p.id)
    db.query('UPDATE post_targets SET published_at = ? WHERE post_id = ?').run(t, p.id)
  })
  for (const [i, p] of published.entries()) {
    const k = [1, 0.6, 1.4, 0.8, 1.9, 1.1][i]
    db.query(
      'UPDATE metrics SET impressions = CAST(impressions * ? AS INT), likes = CAST(likes * ? AS INT) WHERE post_id = ?',
    ).run(k, k, p.id)
  }
  db.close()
  for (let i = 0; i < 3; i++) {
    await c.ok('backup.now')
    await Bun.sleep(1100) // names carry the second
  }

  // Next week, Monday to Sunday, with one post that has its own version for X.
  const monday = new Date()
  monday.setDate(monday.getDate() + ((8 - monday.getDay()) % 7 || 7))
  const day = (d: number, h: number, m = 0) => {
    const t = new Date(monday)
    t.setDate(t.getDate() + d)
    t.setHours(h, m, 0, 0)
    return t
  }
  const brand = ['x', 'linkedin', 'facebook', 'threads']
  const community = ['bluesky', 'mastodon', 'telegram']
  const planned: [string, string[], number, number, number?][] = [
    ['Behind the scenes: how we pick colors for a new theme.', community, 0, 9],
    ['Live Q&A on Thursday at 5 PM. Bring your questions.', brand, 0, 14, 30],
    [
      'New tutorial: schedule a month of posts in ten minutes.',
      ['x', 'bluesky', 'linkedin'],
      1,
      10,
    ],
    ['Studio playlist for focused work.', ['bluesky', 'mastodon'], 2, 12],
    ['Our pricing is now simpler. One plan, everything in it.', [...brand, ...community], 2, 16],
    ['Live Q&A starts in one hour.', ['x', 'threads', 'telegram'], 3, 16],
    ['Weekend reading: five essays on making small software.', community, 4, 11],
    ['Thank you for 10,000 followers!', [...brand, 'bluesky', 'mastodon'], 5, 10, 30],
    ['A quiet Sunday at the studio.', ['facebook', 'threads'], 6, 13],
  ]
  for (const [text, channels, d, h, m] of planned)
    await c.ok('posts.save', {
      channels,
      text,
      overrides: text.startsWith('Live Q&A on') ? { x: `${text} #design` } : undefined,
      // A thread: the next parts go out as replies, or as comments where a channel has no threads.
      thread: text.startsWith('Live Q&A on')
        ? ['We will cover the new pricing and what is coming next.', 'Ask ahead in the replies.']
        : undefined,
      action: 'schedule',
      scheduledAt: day(d, h, m),
    })

  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  await page.goto(s.base)
  await page.getByRole('button', { name: 'Full', exact: true }).click()
  await page.locator('#code-in').fill(await s.code('full', 'Desk'))
  await page.getByRole('button', { name: 'Unlock workspace' }).click()
  await page.getByRole('heading', { name: 'Calendar' }).waitFor()
  const shot = async (p: Page, name: string) => {
    await p.waitForLoadState('networkidle')
    await p.waitForTimeout(300)
    await p.screenshot({ path: join(out, `${name}.png`) })
    console.log(`docs/images/${name}.png`)
  }

  await page.getByRole('button', { name: 'Next week' }).click()
  await shot(page, 'calendar')
  await page.getByText('Live Q&A on Thursday').first().click()
  const dialog = page.getByRole('dialog')
  // Let the dialog finish opening: a click during its animation scrolls it.
  await page.waitForTimeout(500)
  await dialog.locator('.ctab', { hasText: 'X' }).first().click()
  await shot(page, 'composer')
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: /^Inbox/ }).click()
  await page.locator('.th').first().click()
  await shot(page, 'inbox')
  await page.getByRole('button', { name: 'Analytics' }).click()
  await page.getByRole('button', { name: '7 days' }).click()
  await page.locator('.kpi').first().waitFor()
  await shot(page, 'analytics')
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.locator('.set-nav').getByRole('button', { name: 'MCP' }).click()
  await shot(page, 'mcp')
  await page.locator('.set-nav').getByRole('button', { name: 'Backup' }).click()
  await page.locator('.drow', { hasText: 'wingpost-' }).first().waitFor()
  await page.evaluate(() => {
    const h = [...document.querySelectorAll('h3')].find((e) => e.textContent === 'Backups')
    window.scrollBy(0, h!.getBoundingClientRect().top - 90)
  })
  await page
    .locator('.drow', { hasText: 'wingpost-' })
    .first()
    .getByRole('button', { name: 'Restore' })
    .click()
  await shot(page, 'backup')
} finally {
  await browser.close()
  await s.stop()
  void up.stop()
  void s3.stop()
}
