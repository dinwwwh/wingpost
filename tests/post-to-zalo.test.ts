// A Zalo group: a bot of your own posts there.
import { beforeAll, describe, expect, test } from 'bun:test'

import { browser, login, openBrowser, s, see, shot, track, up } from './browser'
import { type Client, signIn, until, uploadMp4, uploadPng, waitForPost } from './harness'

openBrowser()

let c: Client
beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await c.ok('settings.finishSetup')
})
const wrote = (id: string, chat_type: string, display_name = 'Mai') => ({
  event_name: 'message.text.received',
  message: { chat: { id, chat_type }, from: { id: 'u1', display_name }, text: '@Bot Bakery hello' },
})
const sent = () =>
  up
    .find((x) => x.host === 'bot-api.zaloplatforms.com' && /\/send[MPF]/.test(x.path))
    .map((x) => ({ how: x.path.split('/').at(-1), ...x.body }))
const post = async (text: string, more: object = {}) =>
  (await c.ok('posts.save', { channels: ['zalo'], text, action: 'now', ...more })).id

describe('a Zalo group', () => {
  test('it is found by a message there that names the bot', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await login(page, 'full', 'Desk')
    await page.goto(`${s.base}settings/channels`)
    await page.getByRole('button', { name: 'Zalo', exact: true }).click()
    const about = page.locator('.chan-detail')
    const test = page.getByRole('button', { name: /^(Save and test|Test connection)$/ })
    await page.getByLabel('Bot token').fill('77:wrong')
    await page.getByLabel('Name of the group').fill('Bakery friends')
    await test.click()
    await see(about, 'Zalo rejected the bot token.')
    await page.getByLabel('Bot token').fill('77:zalo-secret')
    // Written to the bot, not in the group.
    up.state.zaloHeard = [wrote('u1', 'PRIVATE')]
    await test.click()
    await see(about, 'You wrote to the bot itself')
    up.state.zaloHeard = [wrote('g-bakery', 'GROUP')]
    await shot(page, 'zalo-setup')
    await test.click()
    await see(about, 'Connected')
    await see(about, 'Bakery friends')
    expect(JSON.stringify(await c.ok('channels.list'))).not.toContain('zalo-secret')
    await page.close()
  })

  test('a post goes out with its photos and video, the text with the first', async () => {
    await waitForPost(c, await post('Fresh bread at 8'), 'published')
    expect(sent()).toEqual([{ how: 'sendMessage', chat_id: 'g-bakery', text: 'Fresh bread at 8' }])
    const bread = await uploadPng(c, 'bread.png')
    const oven = await uploadMp4(c)
    const media = [bread, oven].map(({ id }) => ({ id }))
    await waitForPost(c, await post('Look', { media }), 'published')
    expect(sent().slice(1)).toMatchObject([
      { how: 'sendPhoto', chat_id: 'g-bakery', caption: 'Look', photo: expect.anything() },
      { how: 'sendFile', chat_id: 'g-bakery', file: expect.anything() },
    ])
    expect(sent().at(-1)).not.toHaveProperty('caption')
  })

  test('one that stopped half way goes on where it was, also with another photo for the refused one', async () => {
    const before = sent().length
    const [one, two, three] = await Promise.all(
      ['one.png', 'two.png', 'three.png'].map((name) => uploadPng(c, name)),
    )
    up.fail['bot-api.zaloplatforms.com/bot77:zalo-secret/sendPhoto'] = {
      status: 200,
      body: { ok: false, error_code: 424, description: 'Invalid photo' },
      after: 1,
      times: 2,
    }
    const id = await post('Two', { media: [{ id: one.id }, { id: two.id }] })
    const p = await waitForPost(c, id, 'failed')
    expect(p.targets[0].error).toContain('Zalo post failed (424): Invalid photo')
    await c.ok('posts.retry', { id })
    await waitForPost(c, id, 'failed')
    // What is out stays: the first photo, and the text with it.
    const change = (text: string, ...files: { id: string }[]) =>
      c.call('posts.save', {
        id,
        channels: ['zalo'],
        text,
        media: files.map((f) => ({ id: f.id })),
        action: 'now',
      })
    expect((await change('Three', one, three)).error.message).toContain('words of this post are')
    expect((await change('Two', three)).error.message).toContain('The first photo or video is')
    await change('Two', one, three)
    await waitForPost(c, id, 'published')
    const out = sent().slice(before)
    expect(out.map((x) => /\w+\.png/.exec(x.photo)?.[0])).toEqual([
      'one.png',
      'two.png',
      'two.png',
      'three.png',
    ])
    expect(out.map((x) => x.caption)).toEqual(['Two', undefined, undefined, undefined])
  })

  test('what Zalo refuses is said in plain words', async () => {
    const at = 'bot-api.zaloplatforms.com/bot77:zalo-secret/sendMessage'
    const says = async (error_code: number) => {
      up.fail[at] = { status: 200, body: { ok: false, error_code, description: 'No' }, times: 1 }
      return (await waitForPost(c, await post(`Try ${error_code}`), 'failed')).targets[0].error
    }
    expect(await says(423)).toContain('it has a word Zalo does not allow')
    expect(await says(429)).toContain('all the messages Zalo lets it send in a month')
    // Taken out of the group: the channel asks for it, until the bot is back.
    expect(await says(422)).toContain('The bot can’t write in this Zalo group')
    const channel = async () => (await c.ok<any[]>('channels.list')).find((x) => x.id === 'zalo')
    expect((await channel()).status).not.toBe('ok')
    await c.ok('channels.test', { id: 'zalo' })
    expect((await channel()).status).toBe('ok')
    // The group is gone, and a new one takes its place.
    up.state.zaloGroups = ['g-new', 'g-family']
    const test = () => c.ok('channels.test', { id: 'zalo' })
    expect((await test()).error).toContain('The bot can’t write in this Zalo group')
    // Heard there, but the bot may not write: posts do not go to it.
    up.state.zaloHeard = [wrote('g-elsewhere', 'GROUP')]
    expect((await test()).error).toContain('The bot can’t write in this Zalo group')
    await waitForPost(c, await post('Where'), 'failed')
    expect(sent().at(-1)).toMatchObject({ chat_id: 'g-bakery', text: 'Where' })
    up.state.zaloHeard = [wrote('g-new', 'GROUP')]
    expect(await test()).toMatchObject({ ok: true, account: { name: 'Bakery friends' } })
    await waitForPost(c, await post('Moved'), 'published')
    expect(sent().at(-1)).toMatchObject({ chat_id: 'g-new', text: 'Moved' })
    // Too long is said before it is sent.
    const long = await c.call('posts.save', {
      channels: ['zalo'],
      text: 'ă'.repeat(2001),
      action: 'now',
    })
    expect(long.error.message).toContain('Zalo')
  })

  test('the same bot posts in another group too, as an account of its own', async () => {
    const two = await c.ok('channels.add', { platform: 'zalo', app: 'zalo' })
    const test = () => c.ok('channels.test', { id: two.id })
    up.state.zaloJoins = false
    expect((await test()).error).toContain('Zalo says this bot may not join groups.')
    up.state.zaloJoins = true
    up.state.zaloHeard = [wrote('g-new', 'GROUP')]
    expect((await test()).error).toContain('names the bot in the other group')
    up.state.zaloHeard = [wrote('g-family', 'GROUP', 'Ba')]
    expect(await test()).toMatchObject({
      ok: true,
      account: { name: 'The group where Ba wrote' },
    })
    await waitForPost(c, await post('Hi', { channels: [two.id] }), 'published')
    expect(sent().at(-1)).toMatchObject({ chat_id: 'g-family', text: 'Hi' })
  })

  test('a deleted post stays there, and the app says who can remove it', async () => {
    const id = await post('Closed today')
    await waitForPost(c, id, 'published')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await login(page, 'write', 'Till')
    await page.goto(`${s.base}?post=${id}`)
    await see(page.getByRole('dialog'), 'Closed today')
    await shot(page, 'zalo-post')
    await c.ok('posts.remove', { id })
    await until(async () => JSON.stringify(await c.ok('posts.get', { id })).includes('manual'))
    const [there] = (await c.ok('posts.get', { id })).targets
    expect(there.error).toBe('Zalo lets no bot delete a message. An admin of the group can.')
    await page.close()
  })
})
