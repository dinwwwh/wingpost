// People are tagged on a photo, a video or a story on Instagram.
import { describe, expect, test } from 'bun:test'

import { browser, errors, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectInstagram,
  connectInstagramFb,
  connectZernio,
  mcpClient,
  PNG,
  signIn,
  upload,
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
  const p = await c.ok('posts.save', { action: 'now', text: 'With friends', ...post })
  return waitForPost(c, p.id, 'published')
}
/** What the newest Instagram post was made of, and who is tagged on each thing sent for it. */
const container = () => up.state.igContainers[up.state.igPosts[0].container]
const tagsOf = (x: any) => x.user_tags && JSON.parse(x.user_tags)

describe('tagging people on Instagram', () => {
  test('a photo, a reel, a carousel and a story go out with the people tagged on the first file', async () => {
    const c = await ready()
    await connectInstagramFb(c)
    const png = await uploadPng(c, 'one.png')
    const other = await uploadPng(c, 'two.png')
    const clip = await uploadMp4(c)
    const tags = ['@Anna.Bakes', 'ben_99', 'anna.bakes']
    const placed = [
      { username: 'anna.bakes', x: 0.25, y: 0.9 },
      { username: 'ben_99', x: 0.75, y: 0.9 },
    ]
    const post = { channels: ['instagram', 'x'], tags }

    const out = await send({ ...post, media: [{ id: png.id }] })
    expect(out.targets.map((t: any) => t.error)).toEqual([null, null])
    expect(tagsOf(container())).toEqual(placed)

    // Instagram takes no places on a video.
    await send({ ...post, media: [{ id: clip.id }] })
    expect(tagsOf(container())).toEqual([{ username: 'anna.bakes' }, { username: 'ben_99' }])

    await send({ channels: ['instagram'], tags, media: [{ id: png.id }, { id: other.id }] })
    expect(tagsOf(container())).toBeUndefined()
    const items = container()
      .children.split(',')
      .map((id: string) => tagsOf(up.state.igContainers[id]))
    expect(items).toEqual([placed, undefined])

    const before = up.state.igPosts.length
    await send({
      channels: ['instagram'],
      tags,
      story: true,
      media: [{ id: clip.id }, { id: other.id }],
    })
    const stories = up.state.igPosts
      .slice(0, up.state.igPosts.length - before)
      .map((x: any) => tagsOf(up.state.igContainers[x.container]))
    expect(stories.toReversed()).toEqual([placed, undefined])

    await send({ channels: ['instagram-fb'], tags: ['ben_99'], media: [{ id: png.id }] })
    expect(tagsOf(up.state.igFbContainers.at(-1))).toEqual([{ username: 'ben_99', x: 0.5, y: 0.9 }])
    await send({ channels: ['instagram'], media: [{ id: png.id }] })
    expect(tagsOf(container())).toBeUndefined()
    await c.ok('channels.remove', { id: 'instagram-fb' })
  })

  test('through Zernio they are tagged too', async () => {
    const c = await ready()
    up.state.zAccounts.push({ ...up.state.zAccounts[0], id: 'zig', platform: 'instagram' })
    await connectZernio(c, 'zernio-instagram')
    const png = await uploadPng(c, 'zernio.png')
    await send({ channels: ['zernio-instagram'], media: [{ id: png.id }], tags: ['anna.bakes'] })
    expect(up.state.zPosts.at(-1).platforms[0].platformOptions).toEqual({
      userTags: [{ username: 'anna.bakes', x: 0.5, y: 0.9 }],
    })
    await c.ok('channels.remove', { id: 'zernio-instagram' })
  })

  test('twenty people all have a place of their own on the photo, and one more is refused', async () => {
    const c = await ready()
    const png = await uploadPng(c, 'crowd.png')
    const post = { channels: ['instagram'], media: [{ id: png.id }] }
    const tags = Array.from({ length: 20 }, (_, i) => `friend_${i}`)
    await send({ ...post, tags })
    const placed: any[] = tagsOf(container())
    expect(new Set(placed.map((x) => `${x.x} ${x.y}`)).size).toBe(20)
    expect(placed.every((x) => x.y >= 0.05 && x.y <= 0.95)).toBe(true)
    expect(
      await c.err('posts.save', { ...post, text: '', action: 'draft', tags: [...tags, 'last'] }),
    ).toContain('Instagram takes at most 20 tagged people.')
  })

  test('an account Instagram cannot tag is said in plain words', async () => {
    const c = await ready()
    const png = await uploadPng(c, 'nobody.png')
    const { id } = await c.ok('posts.save', {
      channels: ['instagram'],
      text: 'Who is it?',
      media: [{ id: png.id }],
      tags: ['nobody.here'],
      action: 'now',
    })
    expect((await waitForPost(c, id, 'failed')).failReason).toContain(
      'one of the people tagged or invited cannot be. Check the usernames, and that their accounts are public.',
    )
  })

  test('an AI agent tags people, and an edit that does not leaves them as they were', async () => {
    const c = await ready()
    const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'draft' })
    const agent = mcpClient(s.base, token)
    const tool = async (name: string, args: object) =>
      JSON.parse((await agent('tools/call', { name, arguments: args })).body.result.content[0].text)
    const list: any[] = await tool('list_channels', {})
    expect(list.filter((x) => x.options?.includes('instagram_tags')).map((x) => x.id)).toEqual([
      'instagram',
    ])
    const draft = await tool('create_draft', {
      channels: ['instagram'],
      text: 'Together',
      instagram_tags: ['@anna.bakes'],
    })
    expect(draft.instagram_tags).toEqual(['anna.bakes'])
    expect(await tool('update_post', { id: draft.id, text: 'Together again' })).toMatchObject({
      text: 'Together again',
      instagram_tags: ['anna.bakes'],
    })
    const none = await tool('update_post', { id: draft.id, instagram_tags: [] })
    expect(none.instagram_tags).toBeUndefined()
  })

  test('the composer tags them, shows them on the photo, and keeps them', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    const c = await ready()
    const party = await new Bun.Image(PNG).resize(900, 900).png().blob()
    await upload(c, party, 'party.png')
    await login(page, 'write', 'Notebook')
    await page.goto(s.base + 'media')
    await page.locator('.mtile', { hasText: 'party.png' }).click()
    await page.getByRole('button', { name: 'Use in new post' }).click()
    const dialog = page.getByRole('dialog')
    const names = dialog.getByLabel('People to tag')
    const shown = dialog.locator('.pvi-tag')
    await dialog.getByLabel('Post text').fill('A cake for two')
    await dialog.getByRole('button', { name: 'More options' }).click()
    await dialog.getByRole('button', { name: 'Tag people' }).click()
    await page.keyboard.type('@Anna.Bakes, https://www.instagram.com/ben_99/?igsh=MWx @anna.bakes')
    await see(shown.nth(1), 'ben_99')
    expect(await shown.allTextContents()).toEqual(['anna.bakes', 'ben_99'])
    await names.scrollIntoViewIfNeeded()
    await shot(page, '06m-tag-people')

    // Closed by accident, they are all there again.
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached' })
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    expect(await names.inputValue()).toBe('@anna.bakes @ben_99')
    // A story shows them too.
    await dialog.getByRole('button', { name: 'Story', exact: true }).click()
    await dialog.getByRole('button', { name: 'Preview on Instagram' }).click()
    await see(dialog.locator('.pv-story .pvi-tag').first(), 'anna.bakes')
    await shot(page, '06n-tag-people-story')
    await dialog.getByRole('switch', { name: 'Story' }).click()
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await gone(dialog)
    await see(page.locator('.toast'), 'Draft saved')
    await page.goto(s.base + 'queue?filter=draft')
    await page.locator('.qrow', { hasText: 'A cake for two' }).click()
    expect(await names.inputValue()).toBe('@anna.bakes @ben_99')
    await dialog.getByRole('switch', { name: 'Tag people' }).click()
    await shown.first().waitFor({ state: 'detached' })
    await page.close()
    expect(errors).toEqual([])
  })
})
