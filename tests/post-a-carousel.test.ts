// Several photos go to LinkedIn as pages to swipe through.
import { describe, expect, test } from 'bun:test'

import { browser, errors, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectLinkedIn,
  GIF,
  mcpClient,
  phonePhoto,
  photo,
  signIn,
  until,
  upload,
  uploadPng,
  waitForPost,
} from './harness'

openBrowser()

let c: Client
const ready = async () => {
  if (c) return c
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await connectLinkedIn(c)
  await c.ok('settings.finishSetup')
  return c
}
const onLinkedIn = () =>
  up
    .find((x) => x.host === 'api.linkedin.com' && x.path === '/rest/posts')
    .map((x) => x.body.content)

describe('a carousel on LinkedIn', () => {
  test('the photos become its pages in order, upright and whole, while X gets them as photos', async () => {
    const c = await ready()
    const wide = await upload(c, photo(1600, 900, false, true), 'wide.png')
    const phone = await upload(c, await phonePhoto(), 'phone.jpg')
    const huge = await upload(c, photo(5000, 5000, false, true), 'huge.png')
    up.clear()
    const p = await c.ok('posts.save', {
      channels: ['linkedin', 'x'],
      text: 'Three things I learned (so far)\nSwipe to see them.',
      media: [wide, phone, huge].map((m) => ({ id: m.id })),
      carousel: true,
      action: 'now',
    })
    const out = await waitForPost(c, p.id, 'published')
    expect(out.targets.map((t: any) => t.error)).toEqual([null, null])
    expect(onLinkedIn()).toEqual([
      { media: { id: 'urn:li:document:D1', title: 'Three things I learned (so far)' } },
    ])
    const [file] = up.find((x) => x.path === '/dms-uploads/doc1')
    if (process.env.SHOTS) await Bun.write(`${process.env.SHOTS}/carousel.pdf`, file.body)
    const pdf = Buffer.from(file.body).toString('latin1')
    const sizes = ['1600 900', '200 300', '2048 2048']
    expect([...pdf.matchAll(/MediaBox \[0 0 ([\d ]+)\]/g)].map((x) => x[1])).toEqual(sizes)
    const pics = [...pdf.matchAll(/DCTDecode \/Length (\d+) >>\nstream\n/g)].map((x) =>
      new Bun.Image(file.body.slice(x.index + x[0].length).subarray(0, +x[1])).metadata(),
    )
    expect((await Promise.all(pics)).map((x) => `${x.width} ${x.height}`)).toEqual(sizes)
    // Its table of contents says where each object starts.
    const starts = [...pdf.matchAll(/^(\d{10}) 00000 n $/gm)].map((x) => +x[1])
    expect(starts).toHaveLength(11)
    for (const [i, at] of starts.entries())
      expect(pdf.slice(at, at + 12)).toStartWith(`${i + 1} 0 obj\n`)
    const [tweet] = up.find((x) => x.path === '/2/tweets')
    expect(tweet.body.media.media_ids).toHaveLength(3)

    // One photo is no carousel, and a post that never asked for one has none.
    for (const more of [
      { media: [{ id: wide.id }], carousel: true },
      { media: [{ id: wide.id }, { id: phone.id }] },
    ]) {
      up.clear()
      const p = await c.ok('posts.save', {
        channels: ['linkedin'],
        text: `As usual ${more.media.length}`,
        action: 'now',
        ...more,
      })
      await waitForPost(c, p.id, 'published')
      expect(onLinkedIn()[0]).toEqual(
        more.carousel
          ? { media: { id: expect.stringMatching(/^urn:li:image:/), altText: undefined } }
          : { multiImage: { images: [expect.any(Object), expect.any(Object)] } },
      )
    }
  })

  test('a photo with see-through parts, or a GIF, is refused before it would show wrong', async () => {
    const c = await ready()
    const clear = await upload(c, photo(400, 400, true), 'logo.png')
    const other = await uploadPng(c)
    const post = {
      channels: ['linkedin'],
      text: 'Logos',
      media: [{ id: clear.id }, { id: other.id }],
      action: 'schedule',
      scheduledAt: new Date(Date.now() + 3600_000),
    }
    expect(await c.err('posts.save', { ...post, carousel: true })).toBe(
      '400 logo.png has see-through parts, which would show black on LinkedIn. Save it with a background first.',
    )
    // As photos LinkedIn shows them as they are.
    await c.ok('posts.save', post)
    const gif = await upload(c, GIF, 'wave.gif')
    expect(
      await c.err('posts.save', {
        ...post,
        media: [{ id: gif.id }, { id: other.id }],
        carousel: true,
      }),
    ).toBe('400 wave.gif is a GIF, which a carousel on LinkedIn cannot show.')
  })

  test('photos LinkedIn cannot make a carousel of say so, and Retry sends them again', async () => {
    const c = await ready()
    const media = [await uploadPng(c, 'a.png'), await uploadPng(c, 'b.png')]
    up.clear()
    up.fail['api.linkedin.com/rest/documents/'] = {
      status: 200,
      body: { status: 'PROCESSING_FAILED' },
      method: 'GET',
    }
    const p = await c.ok('posts.save', {
      channels: ['linkedin'],
      // The title above the pages is its first 100 letters, never half an emoji.
      text: `${'a'.repeat(99)}🎉 and more`,
      media: media.map((m) => ({ id: m.id })),
      carousel: true,
      action: 'now',
    })
    const failed = await waitForPost(c, p.id, 'failed')
    expect(failed.targets[0].error).toBe('LinkedIn could not make a carousel of these photos.')
    expect(onLinkedIn()).toEqual([])
    await c.ok('posts.retry', { id: p.id })
    await waitForPost(c, p.id, 'published')
    expect(onLinkedIn()).toEqual([
      { media: { id: expect.stringMatching(/^urn:li:document:/), title: 'a'.repeat(99) } },
    ])
  })

  test('an AI agent asks for one, and a later edit keeps it', async () => {
    const c = await ready()
    const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'draft' })
    const agent = mcpClient(s.base, token)
    const tool = async (name: string, args: object) =>
      JSON.parse((await agent('tools/call', { name, arguments: args })).body.result.content[0].text)
    const list: any[] = await tool('list_channels', {})
    expect(list.filter((x) => x.options?.includes('linkedin_carousel')).map((x) => x.id)).toEqual([
      'linkedin',
    ])
    const media = [await uploadPng(c, 'one.png'), await uploadPng(c, 'two.png')]
    const draft = await tool('create_draft', {
      channels: ['linkedin'],
      text: 'Slides',
      media_ids: media.map((m) => m.id),
      linkedin_carousel: true,
    })
    expect(draft.linkedin_carousel).toBe(true)
    expect(await tool('update_post', { id: draft.id, text: 'My slides' })).toMatchObject({
      text: 'My slides',
      linkedin_carousel: true,
    })
  })

  test('the composer offers it for several photos, shows the pages, and keeps the choice', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await ready()
    await login(page, 'write', 'Notebook')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    const dialog = page.getByRole('dialog')
    const swipe = dialog.getByRole('switch', { name: 'Carousel on LinkedIn' })
    const pages = dialog.getByLabel('Photos, scroll sideways')
    await dialog.getByLabel('Post text').fill('Five steps to better bread')
    const add = (name: string) =>
      dialog
        .locator('input[type=file]')
        .first()
        .setInputFiles({ name, mimeType: 'image/png', buffer: photo(800, 1000, false, true) })
    await add('step-1.png')
    await dialog.getByRole('button', { name: 'More options' }).click()
    const turnOn = dialog.getByRole('button', { name: 'Carousel on LinkedIn' })
    await see(dialog.getByRole('button', { name: 'Made with AI' }))
    expect(await turnOn.count()).toBe(0)
    await add('step-2.png')
    await see(turnOn)
    expect(await pages.count()).toBe(0)
    // Turning it on shows how it looks there.
    await turnOn.click()
    await see(pages)
    // Each page whole: a tall photo is not cut.
    const first = pages.locator('img').first()
    await until(async () => {
      const box = await first.boundingBox()
      return !!box && Math.abs(box.width / box.height - 0.8) < 0.01
    })
    await swipe.scrollIntoViewIfNeeded()
    await shot(page, '06i-linkedin-carousel')
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await gone(dialog)
    await see(page.locator('.toast'), 'Draft saved')
    await page.goto(s.base + 'queue?filter=draft')
    await page.locator('.qrow', { hasText: 'Five steps to better bread' }).click()
    await see(swipe)
    expect(await swipe.getAttribute('aria-checked')).toBe('true')
    await page.close()
    expect(errors).toEqual([])
  })
})
