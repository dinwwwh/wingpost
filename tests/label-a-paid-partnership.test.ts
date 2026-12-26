// A post someone pays for goes out with the platform's own "paid partnership" label.
import { describe, expect, test } from 'bun:test'

import { browser, errors, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectInstagram,
  connectInstagramFb,
  connectZernio,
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
  await connectInstagramFb(c)
  await c.ok('settings.finishSetup')
  // Instagram fetches the photo itself.
  await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
  return c
}
const tweets = () => up.find((x) => x.path === '/2/tweets' && x.method === 'POST')
const send = async (post: object) => {
  const c = await ready()
  up.clear()
  const p = await c.ok('posts.save', { action: 'now', text: 'Shoes I love', ...post })
  return waitForPost(c, p.id, 'published')
}

describe('paid partnerships', () => {
  test('a post someone pays for is labelled on X and Instagram, once per thread', async () => {
    const c = await ready()
    const media = [{ id: (await uploadPng(c, 'shoes.png')).id }]
    const channels = ['x', 'instagram-fb', 'facebook', 'bluesky']
    const out = await send({ channels, media, thread: ['And socks'], paid: true })
    expect(out.targets.map((t: any) => t.error)).toEqual([null, null, null, null])
    expect(tweets().map((x) => x.body.paid_partnership)).toEqual([true, undefined])
    expect(up.state.igFbContainers.at(-1)).toMatchObject({ is_paid_partnership: 'true' })

    // Two photos: the label is on the whole post.
    const two = [...media, { id: (await uploadPng(c, 'socks.png')).id }]
    await send({ channels: ['instagram-fb'], media: two, paid: true })
    expect(up.state.igFbContainers.slice(-3).map((x) => x.is_paid_partnership)).toEqual([
      undefined,
      undefined,
      'true',
    ])

    await send({ channels: ['x', 'instagram-fb'], media })
    expect(tweets()[0].body.paid_partnership).toBeUndefined()
    expect(up.state.igFbContainers.at(-1)!.is_paid_partnership).toBeUndefined()
  })

  test('an Instagram account that cannot have the label is sent the post without it', async () => {
    const c = await ready()
    await connectInstagram(c)
    const media = [{ id: (await uploadPng(c, 'older-app.png')).id }]
    await send({ channels: ['instagram'], media, paid: true })
    const made = up.state.igContainers[up.state.igPosts[0].container]
    expect(made.is_paid_partnership).toBeUndefined()
    await c.ok('channels.remove', { id: 'instagram' })
  })

  test('channels through Zernio are labelled too, where the network can', async () => {
    const c = await ready()
    for (const net of ['instagram', 'facebook'])
      up.state.zAccounts.push({ ...up.state.zAccounts[0], id: `z${net}`, platform: net })
    const ids = ['zernio-x', 'zernio-instagram', 'zernio-facebook', 'zernio-linkedin']
    for (const id of ids) await connectZernio(c, id)
    const media = [{ id: (await uploadPng(c, 'zernio.png')).id }]
    await send({ channels: ids, media, paid: true })
    expect(
      Object.fromEntries(
        up.state.zPosts
          .slice(-4)
          .map((x) => [x.platforms[0].platform, x.platforms[0].platformOptions]),
      ),
    ).toEqual({
      twitter: { paidPartnership: true },
      instagram: { isPaidPartnership: true },
      facebook: undefined,
      linkedin: undefined,
    })
    for (const id of ids) await c.ok('channels.remove', { id })
  })

  test('an AI agent says a post is paid for, and an edit that does not say leaves it so', async () => {
    const c = await ready()
    const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'draft' })
    const agent = mcpClient(s.base, token)
    const tool = async (name: string, args: object) =>
      JSON.parse((await agent('tools/call', { name, arguments: args })).body.result.content[0].text)
    const list: any[] = await tool('list_channels', {})
    expect(list.filter((x) => x.options?.includes('paid_partnership')).map((x) => x.id)).toEqual([
      'x',
      'instagram-fb',
    ])
    const post = { channels: ['x'], text: 'New shoes' }
    expect((await tool('create_draft', post)).paid_partnership).toBeUndefined()
    const { id } = await tool('create_draft', { ...post, paid_partnership: true })
    expect(await tool('update_post', { id, text: 'Newer shoes' })).toMatchObject({
      text: 'Newer shoes',
      paid_partnership: true,
    })
    expect(
      (await tool('update_post', { id, paid_partnership: false })).paid_partnership,
    ).toBeUndefined()
  })

  test('the composer offers the label, says where it does not show, and keeps it', async () => {
    await ready()
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Notebook')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    const label = dialog.getByRole('switch', { name: 'Paid partnership' })
    await dialog.getByLabel('Post text').fill('Shoes from a friend')
    await dialog.getByRole('button', { name: 'More options' }).click()
    await dialog.getByRole('button', { name: 'Paid partnership' }).click()
    await see(dialog.getByText('Labelled on X and Instagram; '))
    await see(dialog.getByText('take no label. Say it in the text there.'))
    await label.scrollIntoViewIfNeeded()
    await shot(page, '06n-paid-partnership')
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await see(page.locator('.toast'), 'Draft saved')
    await page.goto(s.base + 'queue?filter=draft')
    await page.locator('.qrow', { hasText: 'Shoes from a friend' }).click()
    await see(label)
    await label.click()
    await see(dialog.getByRole('button', { name: 'Paid partnership' }))
    await page.close()
    expect(errors).toEqual([])
  })
})
