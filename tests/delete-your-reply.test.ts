// Deleting a reply you sent from the Inbox, on its platform too.
import { describe, expect, test } from 'bun:test'

import { browser, errors, gone, login, openBrowser, s, see, shot, T, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectInstagram,
  connectZernio,
  signIn,
  uploadPng,
  waitForPost,
} from './harness'

openBrowser()

let c: Client
const now = () => new Date().toISOString()

/** A post on `channel`, by its id there. */
async function out(channel: string, more = {}) {
  const p = await c.ok('posts.save', {
    channels: [channel],
    text: `On ${channel}`,
    action: 'now',
    ...more,
  })
  return (await waitForPost(c, p.id, 'published')).targets[0].remoteId as string
}
/** Answers the newest conversation on `channel`, and gives it back with the answer in it. */
async function answered(channel: string, text: string) {
  await c.ok('inbox.sync')
  const { key } = (await c.ok('inbox.threads', { channels: [channel] })).threads[0]
  return c.ok('inbox.reply', { key, text })
}
const deleted = () => up.find((x) => x.method === 'DELETE').map((x) => x.path)

describe('delete your reply', () => {
  test(
    'Delete under your own reply takes it down on Facebook and out of the conversation',
    async () => {
      c = await signIn(s, 'full', 'Laptop')
      await connectAll(c)
      await c.ok('settings.finishSetup')
      await out('facebook')
      up.state.fbComments = [
        {
          id: '555_1_c1',
          from: { id: '77', name: 'Fiona' },
          message: 'When is it?',
          created_time: now(),
        },
      ]
      const t = await answered('facebook', 'On Mnoday')
      const page = track(await browser.newPage())
      await login(page, 'full', 'Browser')
      await page.goto(`${s.base}/inbox?c=${encodeURIComponent(t.key)}`)
      await see(page.locator('.msg-me'), 'On Mnoday')
      up.clear()
      const button = page.locator('.msg-me').getByRole('button')
      await button.click()
      await see(button, 'Click again to delete')
      await shot(page, 'delete-reply')
      await button.click({ delay: 500 })
      await see(page.locator('.toast'), 'Reply deleted on Facebook')
      await gone(page.locator('.msg-me'))
      expect(deleted()).toHaveLength(1)
      expect((await c.ok('audit.list', { action: 'inbox.*' }))[0].summary).toBe(
        'Deleted a reply on Facebook: “On Mnoday”',
      )
      // The same words can go out again: this is no retry of the one that is gone.
      await page.locator('#reply-in').fill('On Mnoday')
      await page.getByRole('button', { name: 'Send', exact: true }).click()
      await see(page.locator('.msg-me'), 'On Mnoday')
      expect(errors).toEqual([])
      await page.close()
    },
    T,
  )

  test('one the platform will not delete stays, and theirs are not yours to delete', async () => {
    const t = await answered('facebook', 'Come early')
    const [theirs, yours] = [false, true].map(
      (mine) => t.messages.findLast((m: any) => m.mine === mine).id,
    )
    up.fail['graph.facebook.com/v25.0/'] = {
      status: 403,
      body: { error: { message: '(#200) Not allowed', code: 200 } },
      method: 'DELETE',
    }
    expect(await c.err('inbox.removeReply', { id: yours })).toContain('Not allowed')
    expect((await c.ok('inbox.thread', { key: t.key })).messages.at(-1).text).toBe('Come early')
    expect(await c.err('inbox.removeReply', { id: theirs })).toBe('404 Reply not found')
    const d = await signIn(s, 'draft', 'Phone')
    expect((await d.call('inbox.removeReply', { id: yours })).status).toBe(403)
  })

  test('on Instagram, where a post cannot be deleted, a reply can, also through Zernio', async () => {
    await connectInstagram(c)
    await connectZernio(c, 'zernio-instagram')
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    const media = [{ id: (await uploadPng(c)).id }]
    const [own, zernio] = [
      await out('instagram', { media }),
      await out('zernio-instagram', { media }),
    ]
    await c.ok('settings.savePublicUrl', { url: s.base })
    up.state.igComments[own] = [{ id: 'c1', text: 'Where?', username: 'bea', timestamp: now() }]
    up.state.zComments[zernio] = [
      {
        id: 'zc1',
        message: 'Where?',
        createdTime: now(),
        from: { id: 'Lena', name: 'Lena', username: 'lena', isOwner: false },
        replies: [],
      },
    ]
    for (const channel of ['instagram', 'zernio-instagram']) {
      const t = await answered(channel, 'In Da Lat')
      expect(t.canDelete).toBe(true)
      up.clear()
      const { messages } = await c.ok('inbox.removeReply', { id: t.messages.at(-1).id })
      expect(messages.map((m: any) => m.text)).toEqual(['Where?'])
      expect(deleted()).toEqual([
        channel === 'instagram'
          ? expect.stringMatching(/^\/v26\.0\/\w+$/)
          : expect.stringMatching(/^\/v2\/comments\/zc1%3Ar\d+$/),
      ])
      // The same words again are a new reply, not the one that is gone.
      const again = await c.ok('inbox.reply', { key: t.key, text: 'In Da Lat' })
      await c.ok('inbox.removeReply', { id: again.messages.at(-1).id })
      expect(new Set(deleted()).size).toBe(2)
    }

    // Deleted in the Instagram app already: it leaves the conversation here too.
    const t = await answered('instagram', 'In Hue')
    const nowhere = {
      status: 400,
      body: { error: { message: 'Object does not exist', code: 100, error_subcode: 33 } },
      times: 2,
    }
    up.fail['graph.instagram.com/v26.0/igc'] = nowhere
    const { messages } = await c.ok('inbox.removeReply', { id: t.messages.at(-1).id })
    expect(messages.map((m: any) => m.text)).toEqual(['Where?'])
  })
})
