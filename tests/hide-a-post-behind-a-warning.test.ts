// A content warning: Mastodon shows only its words until someone opens the post.
import { describe, expect, test } from 'bun:test'

import { browser, errors, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectMastodon,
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
    await see(dialog.getByText('Mastodon shows only these words until someone opens the post.'))
    // The preview turns to Mastodon.
    await see(dialog.locator('.pvf-cw'), 'Titanic spoilers')
    await words.scrollIntoViewIfNeeded()
    await shot(page, '06n-content-warning')

    // Closed by accident, the words come back.
    await page.reload()
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    expect(await words.inputValue()).toBe('Titanic spoilers')
    await dialog.getByRole('button', { name: 'Save draft' }).click()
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
