// A short text on Facebook stands on a colour, large and centred, as people make it in Facebook itself.
import { describe, expect, test } from 'bun:test'

import { browser, errors, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectZernio,
  mcpClient,
  PNG,
  signIn,
  uploadPng,
  waitForPost,
} from './harness'

openBrowser()

let c: Client
const ready = async () => {
  if (c) return c
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await c.ok('settings.finishSetup')
  return c
}
const send = async (post: object) => {
  const c = await ready()
  const p = await c.ok('posts.save', { action: 'now', channels: ['facebook'], ...post })
  return waitForPost(c, p.id, 'published')
}
/** What was asked of the Page's feed for a post with these words. */
const asked = (words: string) =>
  up.find((r) => r.path.endsWith('/555/feed') && r.method === 'POST' && r.body.message === words)

describe('a background on Facebook', () => {
  test('a short post goes out on it, without a preview of its link, and other channels are as always', async () => {
    const text = 'We open on Monday! https://example.com/shop'
    const channels = ['facebook', 'x']
    const out = await send({ channels, text, background: 'purple', thread: ['See you there'] })
    expect(out.targets.map((t: any) => t.error)).toEqual([null, null])
    expect(asked(text).map((r) => r.body)).toEqual([
      expect.objectContaining({ text_format_preset_id: '106018623298955' }),
    ])
    expect(asked(text)[0].body.link).toBeUndefined()
    await send({ text: 'No colour' })
    expect(asked('No colour')[0].body.text_format_preset_id).toBeUndefined()
  })

  test('when Facebook refuses the background, the post goes out without it and says so', async () => {
    const answer = { error: { message: 'Invalid parameter', code: 100 } }
    up.fail['graph.facebook.com/v25.0/555/feed'] = { status: 400, body: answer, times: 1 }
    const text = 'Closed today'
    const out = await send({ text, background: 'sunset' })
    expect(out.targets[0].error).toBe('Facebook left the background off.')
    expect(asked(text).map((r) => r.body.text_format_preset_id)).toEqual([
      '303063890126415',
      undefined,
    ])
  })

  test('through Zernio it is too', async () => {
    const c = await ready()
    up.state.zAccounts.push({ ...up.state.zAccounts[0], id: 'zfb', platform: 'facebook' })
    await connectZernio(c, 'zernio-facebook')
    await send({ channels: ['zernio-facebook'], text: 'Good morning', background: 'red' })
    expect(up.state.zPosts.at(-1).platforms[0].platformOptions).toEqual({
      textFormatPresetId: '1903718606535395',
    })
    await c.ok('channels.remove', { id: 'zernio-facebook' })
  })

  test('a long text or a photo on it is refused before the post goes out', async () => {
    const c = await ready()
    const check = async (post: object) =>
      (
        await c.ok('posts.check', {
          channels: ['facebook'],
          text: 'Hi',
          background: 'blue',
          action: 'now',
          ...post,
        })
      ).problems
    expect(await check({ text: 'x'.repeat(130) })).toEqual([])
    expect(await check({ text: 'x'.repeat(135) })).toEqual([
      'The text on the background is 5 characters too long for Facebook.',
    ])
    const media = [{ id: (await uploadPng(c, 'shop.png')).id }]
    expect(await check({ media })).toEqual([
      'A background on Facebook takes no photos or video. Take them off, or turn off the background.',
    ])
    // Nothing to do with a post, or a photo, that does not go to Facebook.
    expect(await check({ media, channels: ['x'] })).toEqual([])
    expect(await check({ media: [{ ...media[0], skip: ['facebook'] }] })).toEqual([])
  })

  test('an AI agent picks one, and an edit that does not say leaves it so', async () => {
    const c = await ready()
    const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'draft' })
    const agent = mcpClient(s.base, token)
    const tool = async (name: string, args: object) =>
      JSON.parse((await agent('tools/call', { name, arguments: args })).body.result.content[0].text)
    const list: any[] = await tool('list_channels', {})
    expect(list.filter((x) => x.options?.includes('facebook_background')).map((x) => x.id)).toEqual(
      ['facebook'],
    )
    const post = { channels: ['facebook'], text: 'Thank you', facebook_background: 'black' }
    const { id } = await tool('create_draft', post)
    expect(await tool('update_post', { id, text: 'Thank you all' })).toMatchObject({
      text: 'Thank you all',
      facebook_background: 'black',
    })
    const off = await tool('update_post', { id, facebook_background: null })
    expect(off.facebook_background).toBeUndefined()
  })

  test('the composer offers it for text alone, shows how it will look, and keeps it', async () => {
    await ready()
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Notebook')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    const offer = dialog.getByRole('button', { name: 'Background on Facebook' })
    const colour = (name: string, pressed: boolean) =>
      dialog.getByRole('button', { name, exact: true, pressed })
    await dialog.getByLabel('Post text').fill('We are hiring a baker')
    await dialog.getByRole('button', { name: 'More options' }).click()
    await offer.click()
    await see(colour('Blue', true))
    await colour('Sunset', false).click()
    await see(colour('Sunset', true))
    const words = dialog.locator('.pv-p-facebook .pvk-bg')
    await see(words, 'We are hiring a baker')
    expect(await words.evaluate((el) => getComputedStyle(el).backgroundImage)).toContain('gradient')
    await words.scrollIntoViewIfNeeded()
    await shot(page, '06p-background')
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await gone(dialog)
    await see(page.locator('.toast'), 'Draft saved')
    await page.goto(s.base + 'queue?filter=draft')
    await page.locator('.qrow', { hasText: 'hiring a baker' }).click()
    await see(colour('Sunset', true))
    // With a photo there is no colour, and none to pick.
    await dialog
      .locator('input[type=file][multiple]')
      .setInputFiles({ name: 'shop.png', mimeType: 'image/png', buffer: PNG })
    await dialog.getByRole('button', { name: 'Preview on Facebook' }).click()
    await see(dialog.locator('.pv-p-facebook .pvm').first())
    expect(await words.count()).toBe(0)
    await page.close()
    expect(errors).toEqual([])
  })
})
