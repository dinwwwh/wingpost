// Arabic, Hebrew and Persian: people's words run from the right, in every place that shows them.
import { describe, expect, test } from 'bun:test'

import type { Locator } from 'playwright'

import { browser, errors, login, openBrowser, s, see, shot, track, up } from './browser'
import { connectAll, signIn, waitForPost } from './harness'

openBrowser()

/** Whether the sentence ends to the left of where it starts, and starts at the right side. */
const fromRight = async (at: Locator, words: string) => {
  await see(at, words)
  return at.evaluate((el, words) => {
    const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
    for (let n = walk.nextNode() as Text; n; n = walk.nextNode() as Text) {
      const i = n.data.indexOf(words)
      if (i < 0) continue
      const one = (k: number) => {
        const r = document.createRange()
        r.setStart(n, k)
        r.setEnd(n, k + 1)
        return r.getBoundingClientRect()
      }
      const [first, last] = [one(i), one(i + words.length - 1)]
      return last.left < first.left
    }
    return null
  }, words)
}

describe('writing from right to left', () => {
  test('a post in Arabic reads right in the composer, its preview, the Calendar and the Queue', async () => {
    const c = await signIn(s, 'full', 'Laptop')
    await connectAll(c)
    await c.ok('settings.finishSetup')
    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    await login(page, 'full', 'Desk')
    await page.getByRole('button', { name: 'New post' }).first().click()
    const words = 'مرحبا بكم.'
    const box = page.getByRole('textbox', { name: 'Post text' })
    await box.fill(`${words}\nSecond line in English.`)
    expect(await fromRight(page.locator('.cm-prev'), words)).toBe(true)
    // A line in English still runs from the left.
    expect(await fromRight(page.locator('.cm-prev'), 'Second line in English.')).toBe(false)
    await shot(page, 'rtl-composer')
    const at = new Date(Date.now() + 3600e3)
    await c.ok('posts.save', {
      channels: ['x', 'bluesky'],
      text: words,
      action: 'schedule',
      scheduledAt: at,
    })
    // Its own week: late on a Sunday that is the next one.
    await page.goto(`${s.base}calendar?d=${at.toLocaleDateString('en-CA')}`)
    expect(await fromRight(page.locator('.ev-text').first(), words)).toBe(true)
    await shot(page, 'rtl-calendar')
    await page.goto(s.base + 'queue')
    expect(await fromRight(page.locator('.qr-text').first(), words)).toBe(true)
    await shot(page, 'rtl-queue')
    await page.close()
  })

  test('so does a reply in Hebrew in the Inbox', async () => {
    const c = await signIn(s, 'full', 'API')
    const p = await c.ok('posts.save', { channels: ['x'], text: 'Hello', action: 'now' })
    const conversation = (await waitForPost(c, p.id, 'published')).targets[0].remoteId
    const words = 'תודה רבה!'
    up.state.xMentions = [
      {
        id: '960',
        text: words,
        author_id: '7',
        conversation_id: conversation,
        created_at: new Date().toISOString(),
      },
    ]
    await c.ok('inbox.sync')
    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    await login(page, 'full', 'Inbox')
    await page.goto(s.base + 'inbox')
    expect(await fromRight(page.locator('.bubble'), words)).toBe(true)
    expect(await fromRight(page.locator('.th-snip'), words)).toBe(true)
    await page.locator('#reply-in').fill('בשמחה.')
    await shot(page, 'rtl-inbox')
    await page.close()
  })

  test('no errors in the browser console', () => {
    expect(errors).toEqual([])
  })

  test('a link copied from a chat, with the unseen direction marks it puts around it, opens the right page', async () => {
    const c = await signIn(s, 'full', 'Chat')
    await connectAll(c)
    const link = 'https://bakery.example/menu'
    for (const pasted of [`\u2068${link}\u2069`, `${link}\u200E`, `${link}\u00AD`]) {
      up.clear()
      const post = { channels: ['bluesky'], text: `القائمة: ${pasted}`, action: 'now' }
      await waitForPost(c, (await c.ok('posts.save', post)).id, 'published')
      const [made] = up.find((r) => r.path.endsWith('createRecord')).map((r) => r.body.record)
      expect(made.facets.map((f: any) => f.features[0].uri)).toEqual([link])
    }
  })

  test('an @name and a #tag copied with unseen marks around them still lead to the person and the tag', async () => {
    const c = await signIn(s, 'full', 'Names')
    await connectAll(c)
    up.clear()
    const text = 'Thanks \u2068@ana.bsky.social\u2069 \u200F#שלום\u200F'
    const post = { channels: ['bluesky'], text, action: 'now' }
    await waitForPost(c, (await c.ok('posts.save', post)).id, 'published')
    const [made] = up.find((r) => r.path.endsWith('createRecord')).map((r) => r.body.record)
    expect(made.facets.map((f: any) => f.features[0].did ?? f.features[0].tag)).toEqual([
      'did:plc:ana.bsky.social',
      'שלום',
    ])
    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    await login(page, 'full', 'Preview')
    await page.getByRole('button', { name: 'New post' }).first().click()
    await page.getByRole('textbox', { name: 'Post text' }).fill(text)
    await see(page.locator('.cm-prev .pv-link', { hasText: '@ana.bsky.social' }).first())
    await page.close()
    // Who one of your own names is there, pasted the same way.
    await c.ok('mentions.save', { name: 'Ana', on: { bluesky: '\u202A@ana.bsky.social\u202C' } })
    const { people } = (await c.ok('state')).general
    expect(people.find((p: any) => p.name === 'Ana').on.bluesky).toBe('ana.bsky.social')
  })
})
