// A trial reel: Instagram shows it only to people who do not follow the account, at first.
import { describe, expect, test } from 'bun:test'

import { browser, errors, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectInstagram,
  connectInstagramFb,
  connectZernio,
  FILM,
  mcpClient,
  signIn,
  uploadMp4,
  uploadPng,
  waitForPost,
} from './harness'

openBrowser()

let c: Client
const ready = async () => {
  if (c) return c
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await connectInstagram(c)
  await c.ok('settings.finishSetup')
  // Instagram fetches the files itself.
  await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
  return c
}
const send = async (post: object) => {
  const c = await ready()
  const p = await c.ok('posts.save', { action: 'now', ...post })
  return waitForPost(c, p.id, 'published')
}
/** What the newest Instagram post was made of. */
const container = () => up.state.igContainers[up.state.igPosts[0].container]
const TRIAL = '{"graduation_strategy":"SS_PERFORMANCE"}'

describe('trial reels on Instagram', () => {
  test('a video goes out as one, and to other channels as usual', async () => {
    const c = await ready()
    const clip = await uploadMp4(c)
    const post = { text: 'Will it fly?', media: [{ id: clip.id }], trial: true }
    const out = await send({ ...post, channels: ['instagram', 'x'] })
    expect(out.targets.map((t: any) => t.error)).toEqual([null, null])
    expect(container()).toMatchObject({ media_type: 'REELS', trial_params: TRIAL })

    await connectInstagramFb(c)
    await send({ ...post, channels: ['instagram-fb'] })
    expect(up.state.igFbContainers.at(-1)).toMatchObject({ trial_params: TRIAL })
    await c.ok('channels.remove', { id: 'instagram-fb' })

    await send({ ...post, channels: ['instagram'], trial: false })
    expect(container().trial_params).toBeUndefined()
  })

  test('through Zernio it is one too', async () => {
    const c = await ready()
    up.state.zAccounts.push({ ...up.state.zAccounts[0], id: 'zig', platform: 'instagram' })
    await connectZernio(c, 'zernio-instagram')
    const clip = await uploadMp4(c)
    await send({
      channels: ['zernio-instagram'],
      text: 'Through Zernio',
      media: [{ id: clip.id }],
      trial: true,
    })
    expect(up.state.zPosts.at(-1).platforms[0].platformOptions).toEqual({
      trialParams: { graduationStrategy: 'SS_PERFORMANCE' },
    })
    await c.ok('channels.remove', { id: 'zernio-instagram' })
  })

  test('without one video, or with collaborators, it is refused rather than shown to everyone', async () => {
    const c = await ready()
    const png = await uploadPng(c, 'still.png')
    const clip = await uploadMp4(c)
    const problems = async (post: object) =>
      (
        await c.ok('posts.check', {
          channels: ['instagram'],
          text: 'Hi',
          trial: true,
          action: 'now',
          ...post,
        })
      ).problems
    const needs = 'A trial reel needs one video and no other file, and is not a story.'
    expect(await problems({ media: [{ id: png.id }] })).toEqual([needs])
    expect(await problems({ media: [{ id: clip.id }, { id: png.id }] })).toEqual([needs])
    expect(await problems({ media: [{ id: clip.id }], story: true })).toEqual([needs])
    expect(await problems({ media: [{ id: clip.id }], collaborators: ['anna'] })).toEqual([
      'A trial reel takes no collaborators. Leave them out.',
    ])
    expect(await problems({ media: [{ id: clip.id }] })).toEqual([])
    // Nothing to do with a post that does not go to Instagram.
    expect(await problems({ channels: ['x'], media: [{ id: png.id }] })).toEqual([])
  })

  test('an AI agent asks for one, and an edit that does not say leaves it so', async () => {
    const c = await ready()
    const clip = await uploadMp4(c)
    const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'draft' })
    const agent = mcpClient(s.base, token)
    const tool = async (name: string, args: object) =>
      JSON.parse((await agent('tools/call', { name, arguments: args })).body.result.content[0].text)
    const list: any[] = await tool('list_channels', {})
    expect(
      list.filter((x) => x.options?.includes('instagram_trial_reel')).map((x) => x.id),
    ).toEqual(['instagram'])
    const draft = await tool('create_draft', {
      channels: ['instagram'],
      text: 'A try',
      media_ids: [clip.id],
      instagram_trial_reel: true,
    })
    expect(draft.instagram_trial_reel).toBe(true)
    expect(await tool('update_post', { id: draft.id, text: 'Another try' })).toMatchObject({
      text: 'Another try',
      instagram_trial_reel: true,
    })
    const off = await tool('update_post', { id: draft.id, instagram_trial_reel: false })
    expect(off.instagram_trial_reel).toBeUndefined()
  })

  test('the composer offers it for a video, and keeps it', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await ready()
    await login(page, 'write', 'Notebook')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    const offer = dialog.getByRole('button', { name: 'Trial reel' })
    const on = dialog.getByRole('switch', { name: 'Trial reel' })
    await dialog.getByLabel('Post text').fill('A first cut')
    await dialog.getByRole('button', { name: 'More options' }).click()
    await see(dialog.getByRole('button', { name: 'Collaborators' }))
    expect(await offer.count()).toBe(0)
    await dialog
      .locator('input[type=file]')
      .first()
      .setInputFiles({ name: 'cut.mp4', mimeType: 'video/mp4', buffer: Buffer.from(FILM) })
    await offer.click()
    await see(dialog.getByText('only to people who do not follow you'))
    // Shared with nobody, so nobody can be invited.
    expect(await dialog.getByRole('button', { name: 'Collaborators' }).count()).toBe(0)
    await on.scrollIntoViewIfNeeded()
    await shot(page, '06m-trial-reel')
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await see(page.locator('.toast'), 'Draft saved')
    await page.goto(s.base + 'queue?filter=draft')
    await page.locator('.qrow', { hasText: 'A first cut' }).click()
    await see(on)
    await on.click()
    await see(offer)
    await see(dialog.getByRole('button', { name: 'Collaborators' }))
    await page.close()
    expect(errors).toEqual([])
  })
})
