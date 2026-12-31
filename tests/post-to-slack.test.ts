// A Slack channel: an app of your own posts there.
import { beforeAll, describe, expect, test } from 'bun:test'

import { browser, login, openBrowser, s, see, shot, track, up } from './browser'
import { type Client, signIn, until, uploadMp4, uploadPng, waitForPost } from './harness'

openBrowser()

let c: Client
beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await c.ok('settings.finishSetup')
})
const post = async (text: string, more: object = {}) =>
  (await c.ok('posts.save', { channels: ['slack'], text, action: 'now', ...more })).id
const channel = async (id = 'slack') =>
  (await c.ok<any[]>('channels.list')).find((x) => x.id === id)
/** The words of a message, in order. */
const said = (m: any) =>
  m.blocks[0].elements.map((x: any) => [
    x.type.replace('rich_text_', ''),
    ...x.elements.map(({ type, ...e }: any) => (type === 'text' && !e.style ? e.text : e)),
  ])

describe('a Slack channel', () => {
  test('the app is made from one link, and found in the channel it was invited to', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await login(page, 'full', 'Desk')
    await page.goto(`${s.base}settings/channels`)
    await page.getByRole('button', { name: 'Slack', exact: true }).click()
    const about = page.locator('.chan-detail')
    const test = page.getByRole('button', { name: /^(Save and test|Test connection)$/ })
    const token = page.getByLabel('Bot User OAuth Token')
    await token.fill('xoxb-wrong')
    await test.click()
    await see(about, 'Slack rejected the bot token.')
    const channels = up.state.slChannels
    up.state.slChannels = []
    await token.fill('xoxb-sl-secret')
    await test.click()
    await see(about, 'The app is in no channel yet. In the Slack channel, write /invite @Wingpost')
    up.state.slChannels = channels
    await shot(page, 'slack-setup')
    await test.click()
    await see(about, 'Connected')
    await see(about, '#bakery')
    expect(JSON.stringify(await c.ok('channels.list'))).not.toContain('sl-secret')
    // The link opens Slack with the name and the permissions filled in.
    await page
      .getByRole('button', { name: /guide|Show me how|How to/i })
      .first()
      .click()
    const guide = page.getByRole('dialog')
    const link = guide.getByRole('link', { name: 'Make the app in Slack' })
    const to = new URL((await link.getAttribute('href'))!)
    expect(to.host).toBe('api.slack.com')
    expect(JSON.parse(to.searchParams.get('manifest_json')!)).toMatchObject({
      display_information: { name: 'Wingpost' },
      oauth_config: { scopes: { bot: expect.arrayContaining(['chat:write', 'files:write']) } },
    })
    await shot(page, 'slack-guide')
    await page.close()
  })

  test('a post shows its bold words, links, quotes and code, and nothing else is taken for a mark', async () => {
    const text = [
      'Open **late** & *not* :smile: <3, see https://bakery.example/menu.',
      '> Best bread',
      '> in town',
      'Take `BREAD10` or [book a table](https://bakery.example/book)',
    ].join('\n')
    const p = await waitForPost(c, await post(text, { noCard: true }), 'published')
    const [m] = up.state.slMessages
    expect(said(m)).toEqual([
      [
        'section',
        'Open ',
        { text: 'late', style: { bold: true } },
        ' & ',
        { text: 'not', style: { italic: true } },
        ' :smile: <3, see ',
        { url: 'https://bakery.example/menu' },
        '.\n',
      ],
      ['quote', 'Best bread\nin town'],
      [
        'section',
        'Take ',
        { text: 'BREAD10', style: { code: true } },
        ' or ',
        { url: 'https://bakery.example/book', text: 'book a table' },
      ],
    ])
    expect(m.text).toContain('book a table https://bakery.example/book')
    expect(up.find((x) => x.path === '/api/chat.postMessage')[0].body.unfurl_links).toBe('false')
    expect(p.targets[0].remoteUrl).toBe(
      `https://bakery.slack.com/archives/C1/p${m.ts.replace('.', '')}`,
    )
    // Changed, pinned and deleted from here.
    const reword = (text: string) => c.ok('posts.reword', { id: p.id, channels: ['slack'], text })
    expect((await reword('Open **later**')).failed).toEqual([])
    expect(said(up.state.slMessages[0])).toEqual([
      ['section', 'Open ', { text: 'later', style: { bold: true } }],
    ])
    // Someone deleted it in Slack.
    up.state.slMessages = []
    expect((await reword('Open')).failed[0].error).toBe('The post is no longer on Slack.')
    await c.ok('posts.remove', { id: p.id })
  })

  test('photos go along with their alt text, and the rest of a thread under the post', async () => {
    const bread = await uploadPng(c, 'bread.png', 'A loaf on a table')
    const oven = await uploadMp4(c)
    const id = await post('Look', {
      media: [{ id: bread.id }, { id: oven.id }],
      thread: ['Baked at 5'],
      firstComment: 'Come by',
      pin: true,
    })
    const p = await waitForPost(c, id, 'published')
    const [first, ...under] = up.state.slMessages
    expect(first.files.map((f: string) => up.state.slFiles[f].alt)).toEqual([
      'A loaf on a table',
      undefined,
    ])
    expect(under.map((m) => [m.thread_ts, m.text])).toEqual([
      [first.ts, 'Baked at 5'],
      [first.ts, 'Come by'],
    ])
    expect(p.targets[0].remoteUrl).toContain(`/C1/p${first.ts.replace('.', '')}`)
    await until(async () =>
      (await c.ok<any[]>('audit.list', {})).some((x) => x.action === 'post.pin'),
    )
    expect(up.state.slMessages[0].pinned).toBe(true)
    // Deleted with its files, which Slack would keep.
    await c.ok('posts.remove', { id })
    await until(async () => up.state.slMessages.length === 0)
    expect(up.state.slFiles).toEqual({})
  })

  test('a thread that stopped half way goes on under the same post', async () => {
    const photo = await uploadPng(c, 'one.png')
    up.fail['slack.com/api/chat.postMessage'] = {
      status: 200,
      body: { ok: false, error: 'restricted_action_thread_locked' },
      times: 1,
    }
    const id = await post('One', { media: [{ id: photo.id }], thread: ['Two'] })
    const p = await waitForPost(c, id, 'failed')
    expect(p.targets[0].error).toContain('Slack’s settings let no app post in this channel')
    await c.ok('posts.retry', { id })
    await waitForPost(c, id, 'published')
    const [one, two, ...more] = up.state.slMessages
    expect(more).toEqual([])
    expect(two).toMatchObject({ thread_ts: one.ts, text: 'Two' })
    await c.ok('posts.remove', { id })
    await until(async () => up.state.slMessages.length === 0)
  })

  test('a photo is not sent again when Slack does not say where it went', async () => {
    const photo = await uploadPng(c, 'late.png')
    // Slack is away right after it took the photo.
    up.fail['slack.com/api/files.info'] = { status: 503, body: 'away', times: 2 }
    const id = await post('One', { media: [{ id: photo.id }], thread: ['Two'] })
    await waitForPost(c, id, 'published')
    const [one, two, ...more] = up.state.slMessages
    expect(more).toEqual([])
    expect(two).toMatchObject({ thread_ts: one.ts, text: 'Two' })
    await c.ok('posts.remove', { id })
    await until(async () => up.state.slMessages.length === 0)
  })

  test('a second channel is an account of its own, and one the app left asks for it back', async () => {
    up.state.slChannels = [
      { id: 'C1', name: 'bakery' },
      { id: 'C2', name: 'news' },
    ]
    const { id } = await c.ok('channels.add', { platform: 'slack', app: 'slack' })
    await c.ok('channels.test', { id })
    expect((await channel(id)).name).toContain('#news')
    await waitForPost(c, await post('To both', { channels: ['slack', id] }), 'published')
    expect(new Set(up.state.slMessages.map((m) => m.channel))).toEqual(new Set(['C1', 'C2']))
    // Out of the first one: posts never go to another channel by themselves.
    up.state.slChannels = [{ id: 'C2', name: 'news' }]
    const p = await waitForPost(c, await post('Where?'), 'failed')
    expect(p.targets[0].error).toContain('The app can’t post in this Slack channel any more')
    await c.call('channels.test', { id: 'slack' })
    expect((await channel()).status).not.toBe('ok')
    expect(up.state.slMessages).toHaveLength(2)
    up.state.slChannels.push({ id: 'C1', name: 'bakery' })
    await c.ok('channels.test', { id: 'slack' })
    expect((await channel()).status).toBe('ok')
  })

  test('the composer shows it as Slack will', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await login(page, 'write', 'Writer')
    await page.getByRole('button', { name: 'New post' }).first().click()
    const dialog = page.getByRole('dialog')
    await dialog
      .locator('#cm-text')
      .fill('Open **late**, see [the menu](https://bakery.example/m) #bread')
    const preview = dialog.locator('.cm-prev')
    await see(preview.locator('b', { hasText: 'late' }))
    await see(preview.locator('.pv-link', { hasText: 'the menu' }))
    expect(await preview.locator('.pv-link').count()).toBe(1)
    await shot(page, 'slack-preview')
    await page.close()
  })
})
