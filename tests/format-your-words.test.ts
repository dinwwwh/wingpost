// Bold, italics and links in words: shown on Telegram and Discord, left out everywhere else.
import { describe, expect, test } from 'bun:test'

import { browser, errors, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectDiscord,
  connectTelegram,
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
  await connectTelegram(c)
  await connectDiscord(c)
  await c.ok('settings.finishSetup')
  return c
}
const send = async (post: object) => {
  const c = await ready()
  up.clear()
  const p = await c.ok('posts.save', { action: 'now', ...post })
  await waitForPost(c, p.id, 'published')
  return p.id as string
}
const telegram = (method = 'sendMessage') =>
  up.find((x) => x.path.endsWith(`/${method}`)).map((x) => x.body)
const discord = () =>
  up
    .find((x) => x.host === 'discord.com' && x.method === 'POST')
    .map((x) => JSON.parse(x.body.payload_json).content)

describe('words with formatting', () => {
  test('bold, italics and links show on Telegram and Discord, and the others get plain words', async () => {
    await send({
      channels: ['telegram', 'discord', 'x', 'bluesky'],
      text: '# News\n**Open** _late_: [see the menu](https://files.example/a_b) 2*3*4',
    })
    const [{ text, entities }] = telegram()
    expect(text).toBe('News\nOpen late: see the menu 2*3*4')
    expect(entities).toEqual([
      { type: 'bold', offset: 0, length: 4 },
      { type: 'bold', offset: 5, length: 4 },
      { type: 'italic', offset: 10, length: 4 },
      { type: 'text_link', offset: 16, length: 12, url: 'https://files.example/a_b' },
    ])
    // What is not meant as a mark shows as it was typed.
    expect(discord()).toEqual([
      '**News**\n**Open** _late_: [see the menu](https://files.example/a_b) 2\\*3\\*4',
    ])
    const plain = 'News\nOpen late: see the menu https://files.example/a_b 2*3*4'
    expect(up.find((x) => x.path === '/2/tweets').map((x) => x.body.text)).toEqual([plain])
    const [post] = up.find((x) => x.path.endsWith('createRecord'))
    // Bluesky shows a link without its https://.
    expect(post.body.record.text).toBe(plain.replace('https://', ''))
  })

  test('under a photo, behind a warning, and once the words are changed', async () => {
    const c = await ready()
    const photo = await uploadPng(c, 'pier.png')
    await send({ channels: ['telegram'], text: 'The **pier**', media: [{ id: photo.id }] })
    const [sent] = telegram('sendPhoto')
    expect(sent.caption).toBe('The pier')
    expect(JSON.parse(sent.caption_entities)).toEqual([{ type: 'bold', offset: 4, length: 4 }])
    await send({ channels: ['telegram'], text: 'He **dies**', warning: 'Spoiler' })
    expect(telegram()[0]).toMatchObject({
      text: 'Spoiler\n\nHe dies',
      entities: [
        { type: 'spoiler', offset: 9, length: 7 },
        { type: 'bold', offset: 12, length: 4 },
      ],
    })
    const id = await send({ channels: ['telegram'], text: 'Open' })
    await c.ok('posts.reword', { id, channels: ['telegram'], text: '_Closed_' })
    expect(telegram('editMessageText')[0]).toMatchObject({
      text: 'Closed',
      entities: [{ type: 'italic', offset: 0, length: 6 }],
    })
  })

  test('marks and hidden addresses do not count toward the limit of Telegram', async () => {
    const c = await ready()
    const check = async (text: string) =>
      (await c.ok('posts.check', { channels: ['telegram'], text, action: 'now' })).problems
    expect(await check(`**${'a'.repeat(4096)}**`)).toEqual([])
    expect(await check(`**${'a'.repeat(4097)}**`)).toEqual([
      'The Telegram version is 1 character too long.',
    ])
  })

  test('the question of a poll has no marks', async () => {
    await send({
      channels: ['telegram', 'discord'],
      text: 'A **big** day\n**Tea** or coffee?',
      poll: { options: ['Tea', 'Coffee'], days: 1 },
    })
    expect(telegram('sendPoll')[0]).toMatchObject({
      question: 'Tea or coffee?',
      description: 'A big day',
    })
    expect(discord()).toEqual(['A **big** day'])
  })

  test('names, faces and stars that are no marks stay as typed', async () => {
    const text = '@_anna_ -_- ¯\\_(ツ)_/¯ *sighs* f**k a_b_c __init__ #_x'
    await send({ channels: ['x', 'telegram'], text })
    expect(up.find((x) => x.path === '/2/tweets')[0].body.text).toBe(text)
    expect(telegram()[0].text).toBe(text)
    expect(telegram()[0].entities).toBeUndefined()
  })

  test('the composer has buttons and keys for it, and its preview shows it', async () => {
    await ready()
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Bold')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    const words = dialog.locator('#cm-text')
    const format = dialog.getByRole('group', { name: 'Formatting' })
    const pick = (what: string) =>
      words.evaluate((box: HTMLTextAreaElement, what) => {
        box.focus()
        box.setSelectionRange(box.value.indexOf(what), box.value.indexOf(what) + what.length)
      }, what)
    await words.fill('Open late: see the menu')
    // A space picked along with the word stays outside.
    await pick('Open ')
    await format.getByRole('button', { name: 'Bold' }).click()
    expect(await words.inputValue()).toBe('**Open** late: see the menu')
    // Pressed again, it is taken off.
    await format.getByRole('button', { name: 'Bold' }).click()
    expect(await words.inputValue()).toBe('Open late: see the menu')
    await page.keyboard.press('ControlOrMeta+b')
    await pick('late')
    await page.keyboard.press('ControlOrMeta+i')
    await pick('see the menu')
    await format.getByRole('button', { name: 'Link' }).click()
    await page.keyboard.type('https://files.example/menu')
    expect(await words.inputValue()).toBe(
      '**Open** _late_: [see the menu](https://files.example/menu)',
    )
    await see(dialog, 'Bold, italics and links in words show on Telegram and Discord.')
    await see(dialog, 'get the words without the marks.')
    await dialog.getByRole('button', { name: 'Preview on Telegram' }).click()
    const preview = dialog.locator('.cm-prev')
    await see(preview, 'Open late: see the menu')
    await see(preview.locator('b', { hasText: 'Open' }))
    await see(preview.locator('i', { hasText: 'late' }))
    await shot(page, 'formatting')
    await dialog.getByRole('button', { name: 'Preview on X' }).click()
    await see(preview, 'Open late: see the menu files.example/menu')
    // Only where a channel shows it.
    for (const name of ['Telegram', 'Discord'])
      await dialog.getByRole('button', { name, exact: true }).click()
    await gone(format)
    await see(dialog, 'get the words without the marks.')
    await page.close()
    expect(errors).toEqual([])
  })

  test('lists and the activity log name a post without its marks', async () => {
    const c = await ready()
    await c.ok('posts.save', {
      channels: ['telegram'],
      text: '**Soup** is _back_',
      action: 'draft',
    })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Lists')
    await page.goto(s.base + 'queue?filter=draft')
    await see(page.locator('.qrow'), 'Soup is back')
    await page.goto(s.base + 'settings/activity')
    await see(page.locator('main'), 'Soup is back')
    await page.close()
  })

  test('an AI agent can write it', async () => {
    const c = await ready()
    const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'write' })
    const agent = mcpClient(s.base, token)
    up.clear()
    const args = { channels: ['telegram', 'bluesky'], text: 'Our **new** bread' }
    const r = (await agent('tools/call', { name: 'publish_now', arguments: args })).body.result
    expect(r.structuredContent.notes).toBeUndefined()
    await waitForPost(c, r.structuredContent.id, 'published')
    expect(telegram()[0].entities).toEqual([{ type: 'bold', offset: 4, length: 3 }])
    const [post] = up.find((x) => x.path.endsWith('createRecord'))
    expect(post.body.record.text).toBe('Our new bread')
  })
})
