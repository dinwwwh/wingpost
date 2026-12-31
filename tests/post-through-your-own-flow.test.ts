// A webhook channel: a flow of your own (n8n, Zapier, Make) gets the post and takes it anywhere.
import { beforeAll, describe, expect, test } from 'bun:test'

import { browser, login, openBrowser, s, see, shot, track, up } from './browser'
import { type Client, signIn, until, uploadPng, waitForPost } from './harness'

openBrowser()

const FLOW = 'https://n8n.example/webhook/7f3c-secret'
let c: Client
beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await c.ok('settings.savePublicUrl', { url: 'https://wingpost.test' })
  await c.ok('settings.finishSetup')
})
const calls = () => up.find((x) => x.host === 'n8n.example' && x.method === 'POST')
const post = (text: string, more: object = {}) =>
  c.ok('posts.save', { channels: ['webhook'], text, action: 'now', ...more })

describe('a flow of your own', () => {
  test('it is added by its address, which starts nothing yet', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await login(page, 'full', 'Desk')
    await page.goto(`${s.base}settings/channels`)
    await page.getByRole('button', { name: 'Webhook', exact: true }).click()
    await page.getByLabel('Where it posts').fill('WordPress')
    await page.getByLabel('Webhook URL').fill('n8n.example/webhook')
    await page.getByRole('button', { name: 'Save and test' }).click()
    await see(page.locator('.chan-detail'), 'Paste the whole address of the webhook.')
    await page.getByLabel('Webhook URL').fill(FLOW)
    await shot(page, 'webhook-setup')
    await page.getByRole('button', { name: 'Save and test' }).click()
    await see(page.locator('.cd-title').first(), 'WordPress')
    await see(page.locator('.chan-detail'), 'Connected')
    expect(calls()).toHaveLength(0)
    // Its address is a secret: nothing shows it again.
    const all = JSON.stringify([
      await c.ok('state'),
      await c.ok('channels.list'),
      await c.ok('audit.list', {}),
    ])
    expect(all).not.toContain('7f3c-secret')
    await page.close()
  })

  test('it gets the text, the first comment and links to the files, and says where the post is', async () => {
    up.state.flow = '[{"url": "https://blog.example/fresh-bread"}]'
    const photo = await uploadPng(c, 'bread.png')
    const { id } = await post('Fresh bread', {
      thread: ['Until noon'],
      firstComment: 'Order here',
      media: [{ id: photo.id, alt: 'A loaf' }],
    })
    const p = await waitForPost(c, id, 'published')
    expect(p.targets[0].remoteUrl).toBe('https://blog.example/fresh-bread')
    const [got] = calls()
    expect(calls()).toHaveLength(1)
    expect(got.body).toMatchObject({
      id: expect.any(String),
      text: 'Fresh bread\n\nUntil noon',
      comment: 'Order here',
      files: [{ name: 'bread.png', type: 'image/png', alt: 'A loaf' }],
    })
    // The link opens without signing in.
    const { url } = got.body.files[0]
    const file = await fetch(url.replace('https://wingpost.test/', s.base))
    expect(file.headers.get('content-type')).toBe('image/png')
  })

  test('an error of the flow shows on the post, which can be sent again under the same id', async () => {
    up.state.flow = 'Accepted'
    const before = calls().length
    up.fail['n8n.example/webhook'] = {
      status: 404,
      body: { message: 'The requested webhook is not registered.' },
    }
    const { id } = await post('Second try')
    const failed = await waitForPost(c, id, 'failed')
    expect(failed.targets[0].error).toBe(
      'The flow is off, or its address has changed. Webhook failed (404): The requested webhook is not registered.',
    )
    await c.ok('posts.retry', { id })
    const p = await waitForPost(c, id, 'published')
    expect(p.targets[0].remoteUrl).toBeFalsy()
    const [first, second] = calls().slice(before)
    expect(second.body.id).toBe(first.body.id)
  })

  test('a post you say went out can be given its link, though the flow never answered', async () => {
    up.fail['n8n.example/webhook'] = { status: 524, body: '' }
    const { id } = await post('No answer')
    await waitForPost(c, id, 'failed')
    await c.ok('posts.markPublished', { id })
    for (const url of ['https://blog.example/wrong', 'https://blog.example/no-answer']) {
      await c.ok('posts.setLink', { id, channel: 'webhook', url })
      expect((await c.ok('posts.get', { id })).targets[0].remoteUrl).toBe(url)
    }
  })

  test('an address that leads elsewhere is told, and not followed', async () => {
    up.fail['n8n.example/webhook'] = { status: 301, body: '' }
    const before = calls().length
    const { id } = await post('Moved')
    const failed = await waitForPost(c, id, 'failed')
    expect(failed.targets[0].error).toContain(
      'This address leads to another one. Paste the one it ends at.',
    )
    expect(calls()).toHaveLength(before + 1)
    await c.ok('posts.remove', { id })
  })

  test('it can get another name without pasting its address again', async () => {
    await c.ok('channels.saveKeys', { id: 'webhook', keys: { name: '👩‍💻 My blog' } })
    const { ok, account } = await c.ok('channels.test', { id: 'webhook' })
    // An emoji made of several stays one.
    expect([ok, account.name]).toEqual([true, '👩‍💻 My blog'])
    const { id } = await post('Under a new name')
    await waitForPost(c, id, 'published')
  })

  test('a post that is out is deleted by you where the flow put it', async () => {
    const { id } = await post('Gone soon')
    await waitForPost(c, id, 'published')
    await c.ok('posts.remove', { id })
    // Looked at in the background, a moment later.
    const why = await until(async () => (await c.ok('posts.get', { id })).targets[0].error)
    expect(why).toBe('Your own flow posted it, so delete it there.')
  })
})
