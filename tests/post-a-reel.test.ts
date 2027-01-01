// Reels on Instagram: a trial reel is shown only to people who do not follow the account, at first,
// and one can be under Reels only, not on the grid.
import { describe, expect, test } from 'bun:test'

import { browser, errors, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectInstagram,
  connectInstagramFb,
  connectZernio,
  FILM,
  mcpClient,
  serverDb,
  signIn,
  until,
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
    await gone(dialog)
    await see(page.locator('.toast'), 'Draft saved')
    await page.goto(s.base + 'queue?filter=draft')
    await page.locator('.qrow', { hasText: 'A first cut' }).click()
    await see(on)
    await on.click()
    await see(offer)
    await dialog.getByRole('button', { name: 'More options' }).click()
    await see(dialog.getByRole('button', { name: 'Collaborators' }))
    await page.close()
    expect(errors).toEqual([])
  })
})

describe('a reel that stays off the grid', () => {
  test('goes out under Reels only, and to other channels as usual', async () => {
    const c = await ready()
    const clip = await uploadMp4(c)
    const post = { text: 'Only under Reels', media: [{ id: clip.id }], reelsOnly: true }
    const out = await send({ ...post, channels: ['instagram', 'x'] })
    expect(out.targets.map((t: any) => t.error)).toEqual([null, null])
    expect(container()).toMatchObject({ media_type: 'REELS', share_to_feed: 'false' })

    const { id } = await c.ok('channels.add', { platform: 'zernio-instagram' })
    await c.ok('channels.saveKeys', { id, keys: { apiKey: 'sk_test' } })
    await c.ok('channels.test', { id })
    await send({ ...post, channels: [id] })
    expect(up.state.zPosts.at(-1).platforms[0].platformOptions).toEqual({ shareToFeed: false })
    await c.ok('channels.remove', { id })

    await send({ ...post, channels: ['instagram'], reelsOnly: false })
    expect(container().share_to_feed).toBeUndefined()
  })

  test('needs one video, and is no trial reel', async () => {
    const c = await ready()
    const png = await uploadPng(c, 'still.png')
    const clip = await uploadMp4(c)
    const problems = async (post: object) =>
      (
        await c.ok('posts.check', {
          channels: ['instagram'],
          text: 'Hi',
          reelsOnly: true,
          action: 'now',
          ...post,
        })
      ).problems
    const needs = '“Reels tab only” needs one video and no other file, and is not for a story.'
    expect(await problems({ media: [{ id: png.id }] })).toEqual([needs])
    expect(await problems({ media: [{ id: clip.id }], story: true })).toEqual([needs])
    expect(await problems({ media: [{ id: clip.id }], trial: true })).toEqual([
      'A trial reel is not on your grid either. Turn off “Reels tab only” or the trial.',
    ])
    expect(await problems({ media: [{ id: clip.id }] })).toEqual([])
    expect(await problems({ channels: ['x'], media: [{ id: png.id }] })).toEqual([])
  })

  test('is picked in the composer, and the Grid leaves it out', async () => {
    const c = await ready()
    const at = new Date(Date.now() + 26 * 3600_000)
    const plan = async (text: string) => {
      const clip = await uploadMp4(c)
      const media = [{ id: clip.id }]
      const post = { channels: ['instagram'], text, media, action: 'schedule', scheduledAt: at }
      return c.ok('posts.save', post)
    }
    await plan('On my grid')
    const p = await plan('Off my grid')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Tablet')
    await page.goto(s.base)
    await page.getByRole('button', { name: 'Grid', exact: true }).click()
    const cell = (text: string) => page.getByRole('button', { name: text })
    await see(cell('On my grid'))
    await cell('Off my grid').click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: 'More options' }).click()
    await dialog.getByRole('button', { name: 'Reels tab only' }).click()
    await see(dialog.getByText('under Reels but not on the grid of your profile'))
    // A trial reel is not on the grid either: it is one or the other.
    await dialog.getByRole('button', { name: 'Trial reel' }).click()
    await gone(dialog.getByRole('switch', { name: 'Reels tab only' }))
    await dialog.getByRole('switch', { name: 'Trial reel' }).click()
    const on = dialog.getByRole('switch', { name: 'Reels tab only' })
    await on.scrollIntoViewIfNeeded()
    await shot(page, '06m-reels-only')
    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
    await gone(dialog)
    expect(await c.ok('posts.get', { id: p.id })).toMatchObject({ reelsOnly: true, trial: false })
    await gone(cell('Off my grid'))
    await see(cell('On my grid'))
    await page.close()
    expect(errors).toEqual([])
  })

  test('an AI agent can ask for it', async () => {
    const c = await ready()
    const clip = await uploadMp4(c)
    const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'draft' })
    const agent = mcpClient(s.base, token)
    const args = {
      channels: ['instagram'],
      text: 'By an agent',
      media_ids: [clip.id],
      instagram_reels_tab_only: true,
    }
    const { body } = await agent('tools/call', { name: 'create_draft', arguments: args })
    expect(JSON.parse(body.result.content[0].text)).toMatchObject({
      instagram_reels_tab_only: true,
    })
  })
})
test('with a song Instagram or Facebook blocks or mutes somewhere, it says where, and over what', async () => {
  const c = await ready()
  const clip = await uploadMp4(c)
  const post = { text: 'Dancing', media: [{ id: clip.id }] }
  const db = serverDb(s)
  const looks = () =>
    db
      .query("SELECT * FROM jobs WHERE kind = 'post.stays' AND status IN ('pending', 'running')")
      .all().length
  const look = async (found?: object, on = 'instagram') => {
    const { id } = await send({ ...post, channels: [on] })
    up.state.metaCopyright = found
    db.run("UPDATE jobs SET run_at = 0 WHERE kind = 'post.stays'")
    await until(async () => !looks())
    up.state.metaCopyright = undefined
    return (await c.ok('posts.get', { id })).targets[0].error
  }
  const owner = (...actions: object[]) => ({
    content_title: 'In My Feelings',
    author: 'Drake',
    owner_copyright_policy: { name: 'UMG', actions },
  })
  const status = { status: 'complete', matches_found: true }
  expect(await look()).toBeNull()
  expect(await look({ status: { ...status, matches_found: false } })).toBeNull()
  // Its owner only counts who watches.
  const track = { action: 'TRACK', territories: '1', geos: ['Italy'] }
  expect(await look({ status, copyright_matches: [owner(track)] })).toBeNull()
  const block = { action: 'BLOCK', territories: '2', geos: ['Canada', 'India'] }
  const mute = { action: 'MUTE', territories: '6', geos: ['A', 'B', 'C', 'D', 'E', 'F'] }
  expect(await look({ status, copyright_matches: [owner(track, block, mute)] })).toBe(
    'Instagram: The video is blocked in Canada and India and has no sound in 6 countries, over “In My Feelings” by Drake. The Instagram app says more.',
  )
  expect(await look({ status, copyright_matches: [owner(track)] }, 'facebook')).toBeNull()
  expect(await look({ status, copyright_matches: [owner(block)] }, 'facebook')).toBe(
    'Facebook: The video is blocked in Canada and India, over “In My Feelings” by Drake. Meta Business Suite says more.',
  )
  db.close()
})
