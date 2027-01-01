// Other Instagram accounts are invited to share a post: once they accept, it is on their profile too.
import { describe, expect, test } from 'bun:test'

import { browser, errors, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectInstagram,
  connectInstagramFb,
  connectZernio,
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

describe('collaborators on Instagram', () => {
  test('a photo, a reel and a carousel go out with their invitations, and other channels as usual', async () => {
    const c = await ready()
    await connectInstagramFb(c)
    const png = await uploadPng(c, 'one.png')
    const other = await uploadPng(c, 'two.png')
    const clip = await uploadMp4(c)
    for (const [media, collaborators, sent] of [
      [[png], ['@Anna.Bakes', 'ben_99', 'anna.bakes'], ['anna.bakes', 'ben_99']],
      [[clip], ['https://www.instagram.com/Anna.Bakes?igsh=MWx'], ['anna.bakes']],
      [[png, other], ['anna.bakes'], ['anna.bakes']],
    ] as const) {
      const out = await send({
        channels: ['instagram', 'x'],
        text: 'Baked together',
        media: media.map((m) => ({ id: m.id })),
        collaborators,
      })
      expect(out.targets.map((t: any) => t.error)).toEqual([null, null])
      expect(JSON.parse(container().collaborators)).toEqual(sent)
      // Not on each photo of a carousel.
      for (const id of container().children?.split(',') ?? [])
        expect(up.state.igContainers[id].collaborators).toBeUndefined()
    }
    const viaFacebook = {
      channels: ['instagram-fb'],
      text: 'Through Facebook',
      media: [{ id: png.id }],
      collaborators: ['ben_99', 'anna.bakes'],
    }
    expect((await send(viaFacebook)).targets[0].error).toBeNull()
    expect(up.state.igFbContainers.at(-1)).toMatchObject({
      collaborators: '["ben_99","anna.bakes"]',
    })
    // One said yes, the other has still to.
    up.state.igJoined = ['ben_99']
    const { id } = await send(viaFacebook)
    expect(await c.ok('posts.joined', { id })).toEqual([
      { name: 'ben_99', yes: true },
      { name: 'anna.bakes', yes: false },
    ])
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'read', 'Office')
    await page.goto(`${s.base}?post=${id}`)
    await see(page.getByText('@ben_99 accepted. Still to answer: @anna.bakes.'))
    await shot(page, 'who-accepted')
    await page.close()
    // Instagram away for a moment: nothing is said.
    up.fail['/collaborators'] = { status: 500, body: {} }
    expect(await c.ok('posts.joined', { id })).toEqual([])
    // Out without one of them, which Meta says nowhere but in its list: said with the post.
    up.state.igNoInvites = ['ben_99']
    expect((await send(viaFacebook)).targets[0].error).toBe(
      'Instagram (@me.insta 1): Not invited to share it: @ben_99. An account must be public and take invites. Then you can invite it in the Instagram app.',
    )
    up.state.igNoInvites = []
    await send({ channels: ['instagram'], text: 'Alone', media: [{ id: png.id }] })
    expect(container().collaborators).toBeUndefined()
    await c.ok('channels.remove', { id: 'instagram-fb' })
  })

  test('through Zernio they are invited too', async () => {
    const c = await ready()
    up.state.zAccounts.push({ ...up.state.zAccounts[0], id: 'zig', platform: 'instagram' })
    await connectZernio(c, 'zernio-instagram')
    const png = await uploadPng(c, 'zernio.png')
    const sent = await send({
      channels: ['zernio-instagram'],
      text: 'Through Zernio',
      media: [{ id: png.id }],
      collaborators: ['anna.bakes'],
    })
    expect(up.state.zPosts.at(-1).platforms[0].platformOptions).toEqual({
      collaborators: ['anna.bakes'],
    })
    up.state.igJoined = ['anna.bakes']
    expect(await c.ok('posts.joined', { id: sent.id })).toEqual([{ name: 'anna.bakes', yes: true }])
    // Out without one of them: said with the post.
    up.state.zDropped = [{ username: 'anna.bakes', reason: 'The user cannot be tagged.' }]
    const out = await send({
      channels: ['zernio-instagram'],
      text: 'Alone',
      media: [{ id: png.id }],
      collaborators: ['anna.bakes'],
    })
    expect(out.targets[0].error).toBe(
      'Instagram via Zernio: Instagram did not invite @anna.bakes (The user cannot be tagged).',
    )
    // The same for what Zernio itself leaves out.
    up.state.zWarnings = ['platforms[0].platformOptions.collaborators: @anna.bakes was not sent.']
    const without = await send({
      channels: ['zernio-instagram'],
      text: 'Left out',
      media: [{ id: png.id }],
      collaborators: ['anna.bakes'],
    })
    expect(without.targets[0]).toMatchObject({
      status: 'published',
      error: 'Instagram via Zernio: Zernio says: @anna.bakes was not sent.',
    })
    await c.ok('channels.remove', { id: 'zernio-instagram' })
  })

  test('a name that cannot be one, a fourth one and a story are refused before the post is due', async () => {
    const c = await ready()
    const png = await uploadPng(c, 'refused.png')
    const post = { channels: ['instagram'], text: 'Hi', media: [{ id: png.id }], action: 'now' }
    expect(await c.err('posts.save', { ...post, collaborators: ['Anna Bakes'] })).toContain(
      '“anna bakes” is not an Instagram username.',
    )
    expect(await c.err('posts.save', { ...post, collaborators: ['a', 'b', 'c', 'd'] })).toContain(
      'Instagram takes at most 3 collaborators.',
    )
    const story = { ...post, story: true, collaborators: ['anna.bakes'] }
    expect((await c.ok('posts.check', story)).problems).toEqual([
      'A story takes no collaborators. Leave them out.',
    ])
  })

  test('an account Instagram cannot invite is said in plain words, and the post can be sent again without it', async () => {
    const c = await ready()
    const png = await uploadPng(c, 'nobody.png')
    const post = { channels: ['instagram'], text: 'Who is it?', media: [{ id: png.id }] }
    const { id } = await c.ok('posts.save', {
      ...post,
      collaborators: ['nobody.here'],
      action: 'now',
    })
    const failed = await waitForPost(c, id, 'failed')
    expect(failed.failReason).toContain(
      'one of the people tagged or invited cannot be. Check the usernames, and that their accounts are public.',
    )
    await c.ok('posts.save', { ...post, id, collaborators: [], action: 'now' })
    await waitForPost(c, id, 'published')
    expect(container().collaborators).toBeUndefined()
  })

  test('an AI agent names them, and an edit that does not leaves them as they were', async () => {
    const c = await ready()
    const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'draft' })
    const agent = mcpClient(s.base, token)
    const tool = async (name: string, args: object) =>
      JSON.parse((await agent('tools/call', { name, arguments: args })).body.result.content[0].text)
    const list: any[] = await tool('list_channels', {})
    expect(
      list.filter((x) => x.options?.includes('instagram_collaborators')).map((x) => x.id),
    ).toEqual(['instagram'])
    const draft = await tool('create_draft', {
      channels: ['instagram'],
      text: 'Together',
      instagram_collaborators: ['@anna.bakes'],
    })
    expect(draft.instagram_collaborators).toEqual(['anna.bakes'])
    expect(await tool('update_post', { id: draft.id, text: 'Together again' })).toMatchObject({
      text: 'Together again',
      instagram_collaborators: ['anna.bakes'],
    })
    const none = await tool('update_post', { id: draft.id, instagram_collaborators: [] })
    expect(none.instagram_collaborators).toBeUndefined()
  })

  test('the composer adds them, shows them in the preview, and keeps them', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await ready()
    await login(page, 'write', 'Notebook')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    const names = dialog.getByLabel('Instagram usernames')
    const preview = dialog.locator('.pv')
    await dialog.getByLabel('Post text').fill('A cake for two')
    await dialog.getByRole('button', { name: 'More options' }).click()
    await dialog.getByRole('button', { name: 'Collaborators' }).click()
    await page.keyboard.type('@Anna.Bakes')
    await see(preview, 'and anna.bakes')
    await names.fill('@anna.bakes, ben_99')
    await see(preview, 'and 2 others')
    await names.scrollIntoViewIfNeeded()
    await shot(page, '06l-collaborators')

    // Closed by accident, they are all there again.
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached' })
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    expect(await names.inputValue()).toBe('@anna.bakes @ben_99')
    // A story takes none.
    await dialog.getByRole('button', { name: 'Story', exact: true }).click()
    await names.waitFor({ state: 'detached' })
    await dialog.getByRole('switch', { name: 'Story' }).click()
    await see(names)
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await gone(dialog)
    await see(page.locator('.toast'), 'Draft saved')
    await page.goto(s.base + 'queue?filter=draft')
    await page.locator('.qrow', { hasText: 'A cake for two' }).click()
    expect(await names.inputValue()).toBe('@anna.bakes @ben_99')
    await dialog.getByRole('switch', { name: 'Collaborators' }).click()
    await names.waitFor({ state: 'detached' })
    await page.close()
    expect(errors).toEqual([])
  })
})
