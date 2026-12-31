// A content warning: Mastodon, Threads, Telegram and Discord show its words until someone opens the post.
import { describe, expect, test } from 'bun:test'

import { browser, errors, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectDiscord,
  connectMastodon,
  connectTelegram,
  connectThreads,
  mcpClient,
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
  await connectMastodon(c)
  await c.ok('settings.finishSetup')
  return c
}
const statuses = () => [...up.state.mastoStatuses.values()]

describe('a content warning on Mastodon', () => {
  test('hides the post, its thread and its first comment there, and changes nothing elsewhere', async () => {
    const c = await ready()
    const png = await uploadPng(c, 'end.png')
    const p = await c.ok('posts.save', {
      channels: ['mastodon', 'x'],
      text: 'The butler did it',
      thread: ['And the maid knew'],
      firstComment: 'So did the cook',
      media: [{ id: png.id }],
      warning: ' Film spoilers ',
      action: 'now',
    })
    const out = await waitForPost(c, p.id, 'published')
    expect(out.warning).toBe('Film spoilers')
    expect(statuses().map((x) => [x.status, x.spoiler_text])).toEqual([
      ['The butler did it', 'Film spoilers'],
      ['And the maid knew', 'Film spoilers'],
      ['So did the cook', 'Film spoilers'],
    ])
    // X has no warnings, and never sees the words.
    expect(up.state.xPosts).toHaveLength(3)
    expect(JSON.stringify(up.state.xPosts)).not.toContain('Film spoilers')

    const plain = await c.ok('posts.save', { channels: ['mastodon'], text: 'Hi', action: 'now' })
    await waitForPost(c, plain.id, 'published')
    expect(statuses().at(-1).spoiler_text).toBeUndefined()
  })

  test('counts toward the length of every part', async () => {
    const c = await ready()
    const problems = async (post: object) =>
      (
        await c.ok('posts.check', {
          channels: ['mastodon', 'x'],
          text: 'Hi',
          action: 'now',
          ...post,
        })
      ).problems
    const long = 'a'.repeat(495)
    const warning = '1234567890'
    const only = { channels: ['mastodon'] }
    expect(await problems({ ...only, text: long })).toEqual([])
    expect(await problems({ ...only, text: long, warning })).toEqual([
      'The Mastodon version is 5 characters too long.',
    ])
    expect(await problems({ ...only, thread: [long], firstComment: long, warning })).toEqual([
      'Thread post 2 is 5 characters too long for Mastodon.',
      'The first comment is 5 characters too long for Mastodon.',
    ])
    // X does not get it.
    expect(await problems({ text: 'a'.repeat(275), warning })).toEqual([])
    // Taken off a saved draft, it no longer counts; left out, it stays.
    const { id } = await c.ok('posts.save', { ...only, text: long, warning, action: 'draft' })
    expect(await problems({ ...only, id, text: long })).toHaveLength(1)
    expect(await problems({ ...only, id, text: long, warning: null })).toEqual([])
  })

  test('an AI agent writes one, keeps it while it changes the words, and takes it off', async () => {
    const c = await ready()
    const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'draft' })
    const agent = mcpClient(s.base, token)
    const tool = async (name: string, args: object) =>
      JSON.parse((await agent('tools/call', { name, arguments: args })).body.result.content[0].text)
    const list: any[] = await tool('list_channels', {})
    expect(list.filter((x) => x.options?.includes('content_warning')).map((x) => x.id)).toEqual([
      'mastodon',
    ])
    const draft = await tool('create_draft', {
      channels: ['mastodon'],
      text: 'He dies',
      content_warning: 'Book spoilers',
    })
    expect(draft.content_warning).toBe('Book spoilers')
    expect(await tool('update_post', { id: draft.id, text: 'She dies' })).toMatchObject({
      text: 'She dies',
      content_warning: 'Book spoilers',
    })
    const plain = await tool('update_post', { id: draft.id, content_warning: null })
    expect([plain.text, plain.content_warning]).toEqual(['She dies', undefined])
  })

  test('the composer offers it for Mastodon only, counts it, shows it and keeps it', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await ready()
    await login(page, 'write', 'Notebook')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    const offer = dialog.getByRole('button', { name: 'Content warning' })
    const on = dialog.getByRole('switch', { name: 'Content warning' })
    const words = dialog.getByRole('textbox', { name: 'Content warning' })
    await dialog.getByLabel('Post text').fill('The ship sinks')
    await dialog.getByRole('button', { name: 'More options' }).click()
    await see(offer)
    await dialog.getByRole('button', { name: 'Mastodon', exact: true }).click()
    await see(dialog.getByRole('button', { name: 'First comment' }))
    expect(await offer.count()).toBe(0)
    await dialog.getByRole('button', { name: 'Mastodon', exact: true }).click()
    await offer.click()
    await words.fill('Titanic spoilers')
    await see(dialog.getByText('Mastodon shows these words, and the rest once someone opens it.'))
    // The preview turns to Mastodon.
    await see(dialog.locator('.pvf-cw'), 'Titanic spoilers')
    // Its words count in the thread too.
    for (const name of ['X', 'Bluesky', 'Facebook'])
      await dialog.getByRole('button', { name, exact: true }).click()
    await dialog.getByRole('button', { name: 'Add to thread' }).click()
    await dialog.locator('.tp-text').fill('And then')
    await see(dialog.locator('.tpart .ring', { hasText: String(500 - 8 - 16) }))
    await dialog.getByRole('button', { name: 'Remove post 2' }).click()
    for (const name of ['X', 'Bluesky', 'Facebook'])
      await dialog.getByRole('button', { name, exact: true }).click()
    await words.scrollIntoViewIfNeeded()
    await shot(page, '06n-content-warning')

    // Closed by accident, the words come back.
    await page.goto(s.base + 'queue')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    expect(await words.inputValue()).toBe('Titanic spoilers')
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await gone(dialog)
    await see(page.locator('.toast'), 'Draft saved')
    await page.goto(s.base + 'queue?filter=draft')
    await page.locator('.qrow', { hasText: 'The ship sinks' }).click()
    expect(await words.inputValue()).toBe('Titanic spoilers')
    await on.click()
    await see(offer)
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await see(page.locator('.toast'), 'Draft saved')
    const items = await c.ok('posts.list', { status: ['draft'], q: 'ship sinks' })
    expect(items[0].warning).toBeNull()
    await page.close()
    expect(errors).toEqual([])
  })
})

describe('a content warning on Telegram and Discord', () => {
  const warning = 'Film spoilers'
  const connect = async () => {
    const c = await ready()
    const has = (await c.ok<any[]>('channels.list')).map((x) => x.id)
    if (!has.includes('telegram')) await connectTelegram(c)
    if (!has.includes('discord')) await connectDiscord(c)
    return c
  }
  const send = async (post: object) => {
    const c = await connect()
    up.clear()
    const { id } = await c.ok('posts.save', { action: 'now', warning, ...post })
    return waitForPost(c, id, 'published')
  }
  /** What was sent or changed there: the app looks at the chat itself meanwhile (getChat). */
  const onTelegram = () =>
    up
      .find((x) => x.host === 'api.telegram.org' && !x.path.includes('/get'))
      .map((x) => [x.path.split('/').at(-1), x.body] as const)
  const onDiscord = () =>
    up
      .find((x) => x.host === 'discord.com' && x.method === 'POST')
      .map((x) => JSON.parse(x.body.payload_json))
  /** What a spoiler covers in `text`. */
  const under = (text: string, entities: any[]) =>
    entities.map((e) => [e.type, text.slice(e.offset, e.offset + e.length)])

  test('comes first, and the words are covered until someone taps them', async () => {
    await send({
      channels: ['telegram', 'discord'],
      text: '🎬 The *butler* did it https://example.com/end',
      thread: ['And the maid knew'],
    })
    const [[method, msg]] = onTelegram()
    expect([method, msg.text]).toEqual([
      'sendMessage',
      'Film spoilers\n\n🎬 The *butler* did it https://example.com/end\n\nAnd the maid knew',
    ])
    expect(under(msg.text, msg.entities)).toEqual([
      ['spoiler', '🎬 The *butler* did it https://example.com/end\n\nAnd the maid knew'],
    ])
    // The link's card would show what is covered.
    expect(msg.link_preview_options).toEqual({ is_disabled: true })
    expect(onDiscord().map((x) => x.content)).toEqual([
      'Film spoilers\n\n||🎬 The \\*butler\\* did it https://example.com/end||',
      'Film spoilers\n\n||And the maid knew||',
    ])

    await send({ channels: ['telegram', 'discord'], text: 'Nothing to hide', warning: null })
    expect(onTelegram()[0][1]).toEqual({ chat_id: expect.any(String), text: 'Nothing to hide' })
    expect(onDiscord()[0].content).toBe('Nothing to hide')
  })

  test('covers the photos and videos too', async () => {
    const c = await connect()
    const [a, b] = [await uploadPng(c, 'a.png'), await uploadPng(c, 'b.png')]
    await send({ channels: ['telegram', 'discord'], text: 'He dies', media: [{ id: a.id }] })
    const [[one, photo]] = onTelegram()
    expect([one, photo.has_spoiler, photo.caption]).toEqual([
      'sendPhoto',
      'true',
      'Film spoilers\n\nHe dies',
    ])
    expect(under(photo.caption, JSON.parse(photo.caption_entities))).toEqual([
      ['spoiler', 'He dies'],
    ])
    expect(onDiscord()[0].attachments).toMatchObject([{ is_spoiler: true }])

    await send({ channels: ['telegram'], text: '', media: [{ id: a.id }, { id: b.id }] })
    const [[album, { media }]] = onTelegram()
    expect(album).toBe('sendMediaGroup')
    expect(JSON.parse(media)).toEqual([
      { type: 'photo', media: 'attach://f0', caption: 'Film spoilers', has_spoiler: true },
      { type: 'photo', media: 'attach://f1', has_spoiler: true },
    ])
  })

  test('stays when the words are changed once it is out', async () => {
    const c = await connect()
    const p = await send({ channels: ['telegram', 'discord'], text: 'He dies' })
    up.clear()
    const { failed } = await c.ok('posts.reword', {
      id: p.id,
      channels: ['telegram', 'discord'],
      text: 'She dies',
    })
    expect(failed).toEqual([])
    const [[method, msg]] = onTelegram()
    expect([method, msg.text]).toEqual(['editMessageText', 'Film spoilers\n\nShe dies'])
    expect(under(msg.text, msg.entities)).toEqual([['spoiler', 'She dies']])
    const [change] = up.find((x) => x.host === 'discord.com')
    expect(change.body.content).toBe('Film spoilers\n\n||She dies||')
  })

  test('counts toward the length, and hides no poll', async () => {
    const c = await connect()
    const problems = async (post: object) =>
      (await c.ok('posts.check', { warning: '1234567890', action: 'now', ...post })).problems
    const telegram = { channels: ['telegram'] }
    expect(await problems({ ...telegram, text: 'a'.repeat(32_768 - 12) })).toEqual([])
    expect(await problems({ ...telegram, text: 'a'.repeat(32_768 - 11) })).toEqual([
      'The Telegram version is 1 character too long.',
    ])
    const discord = { channels: ['discord'] }
    expect(await problems({ ...discord, text: 'a'.repeat(2000 - 16) })).toEqual([])
    expect(await problems({ ...discord, text: 'a'.repeat(2000 - 15) })).toEqual([
      'The Discord version is 1 character too long.',
    ])
    const poll = { options: ['Yes', 'No'], days: 1 }
    expect(await problems({ channels: ['telegram', 'mastodon'], text: 'Did he?', poll })).toEqual([
      'Telegram cannot hide a poll. Turn off the content warning or the poll.',
    ])
  })

  test('the preview shows what is covered', async () => {
    const c = await connect()
    const png = await uploadPng(c, 'end.png')
    const { id } = await c.ok('posts.save', {
      channels: ['discord', 'telegram'],
      text: 'The ship sinks',
      media: [{ id: png.id }],
      warning,
      action: 'draft',
    })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Notebook')
    await page.goto(s.base + `?post=${id}`)
    const dialog = page.getByRole('dialog')
    for (const name of ['Telegram', 'Discord']) {
      await dialog.getByRole('button', { name: `Preview on ${name}` }).click()
      const pv = dialog.locator(`.pv-p-${name.toLowerCase()}`)
      await see(pv.locator('.pv-cover .pv-text'), 'The ship sinks')
      await see(pv.locator('.pv-cover img'))
      await see(pv.getByText(warning))
      expect(await pv.locator('.pv-cover', { hasText: warning }).count()).toBe(0)
      await shot(page, `06n-content-warning-${name}`)
    }
    await page.close()
    expect(errors).toEqual([])
  })
})

describe('a content warning on Threads', () => {
  const warning = 'Film spoilers 🎬'
  const send = async (post: object) => {
    const c = await ready()
    if (!(await c.ok<any[]>('channels.list')).some((x) => x.id === 'threads')) {
      await connectThreads(c)
      await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    }
    up.clear()
    const { id } = await c.ok('posts.save', {
      channels: ['threads'],
      action: 'now',
      warning,
      ...post,
    })
    return waitForPost(c, id, 'published')
  }
  /** What was made there: its words, what of them is covered, and whether its files are. */
  const made = () =>
    up
      .find((x) => x.host === 'graph.threads.net' && x.path.endsWith('/77/threads'))
      .map(({ body: b }) => [
        b.text,
        JSON.parse(b.text_entities ?? '[]').map((e: any) => [
          e.entity_type,
          b.text.slice(e.offset, e.offset + e.length),
        ]),
        b.is_spoiler_media,
      ])

  test('comes first in each post of a thread, and the words are covered until tapped', async () => {
    await send({ text: 'The 🚢 sinks', thread: ['And he dies'] })
    expect(made()).toEqual([
      [`${warning}\n\nThe 🚢 sinks`, [['SPOILER', 'The 🚢 sinks']], undefined],
      [`${warning}\n\nAnd he dies`, [['SPOILER', 'And he dies']], undefined],
    ])
    await send({ text: 'Nothing to hide', warning: null })
    expect(made()).toEqual([['Nothing to hide', [], undefined]])
  })

  test('covers one photo, and all of several', async () => {
    const c = await ready()
    const [a, b] = [await uploadPng(c, 'a.png'), await uploadPng(c, 'b.png')]
    await send({ text: '', media: [{ id: a.id }] })
    expect(made()).toEqual([[warning, [], 'true']])
    await send({ text: 'He dies', media: [{ id: a.id }, { id: b.id }] })
    // The two photos, then the post that holds them.
    expect(made()).toEqual([
      [undefined, [], undefined],
      [undefined, [], undefined],
      [`${warning}\n\nHe dies`, [['SPOILER', 'He dies']], 'true'],
    ])
  })

  test('does not make a post go out twice when the answer of Threads is lost', async () => {
    up.fail.threads_publish = { status: 200, body: '', method: 'POST', done: true, times: 1 }
    const p = await send({ text: 'Only once' })
    expect(p.targets[0].remoteId).toBeTruthy()
    expect(up.find((x) => x.path.endsWith('/threads_publish'))).toHaveLength(1)
  })

  test('the preview shows what is covered', async () => {
    const c = await ready()
    const png = await uploadPng(c, 'end.png')
    const { id } = await c.ok('posts.save', {
      channels: ['threads'],
      text: 'The ship sinks',
      media: [{ id: png.id }],
      warning,
      action: 'draft',
    })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Desk')
    await page.goto(s.base + `?post=${id}`)
    const pv = page.getByRole('dialog').locator('.pv-p-threads')
    await see(pv.locator('.pv-cover .pv-text'), 'The ship sinks')
    await see(pv.locator('.pv-cover img'))
    await see(pv.getByText(warning))
    await shot(page, 'threads-warning')
    await page.close()
    expect(errors).toEqual([])
  })
})
