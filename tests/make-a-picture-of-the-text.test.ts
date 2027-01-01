// A post of only words goes to Instagram as a picture made in Wingpost.
import { expect, test } from 'bun:test'

import { devices, type Page } from 'playwright'

import { browser, errors, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  connectAll,
  connectDiscord,
  connectInstagramFb,
  signIn,
  until,
  waitForPost,
} from './harness'

openBrowser()

const composerWith = async (page: Page, text: string) => {
  await page.getByRole('button', { name: 'New post' }).first().click()
  const composer = page.getByRole('dialog').filter({ hasText: 'New post' })
  await composer.locator('#cm-text').fill(text)
  return composer
}

test('an article goes to Instagram with the picture of its page, in one press', async () => {
  const c = await signIn(s, 'full', 'API')
  await c.ok('settings.finishSetup')
  await connectAll(c)
  await connectInstagramFb(c)
  const page = track(await browser.newPage({ viewport: { width: 390, height: 844 } }))
  await login(page, 'write', 'Phone')
  const composer = await composerWith(page, 'New on the blog: files.example.com/article')
  await see(composer.getByRole('alert'), 'Instagram needs a photo or video.')
  await shot(page, 'picture-of-the-page-offered')
  await composer
    .getByRole('button', { name: 'Use the picture of files.example.com for Instagram' })
    .click()
  // The others show the page itself, with its picture.
  await see(composer.getByText('Only on Instagram', { exact: true }))
  expect((await c.ok('media.list')).items).toMatchObject([{ name: 'article', kind: 'image' }])
  await shot(page, 'picture-of-the-page')
  // A page without one says so.
  await composer.getByRole('button', { name: /^Remove/ }).click()
  await composer.locator('#cm-text').fill('Read this: https://files.example/described')
  await composer.getByRole('button', { name: /^Use the picture of files.example for / }).click()
  await see(page.locator('.toast').first(), 'the page names no picture of its own')
  await page.close()
}, 60_000)

test('a post of only words goes to Instagram as a picture, and everywhere else as it is', async () => {
  const c = await signIn(s, 'full', 'API')
  await c.ok('settings.finishSetup')
  await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
  await connectAll(c)
  await connectInstagramFb(c)
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, 'full', 'Writer')
  const text = 'Nobody reads the manual until the oven is on fire. https://a.example #baking #life'
  const composer = await composerWith(page, text)
  await see(composer.getByRole('alert'), 'Instagram needs a photo or video.')
  await composer.getByRole('button', { name: 'Make a picture of the text for Instagram' }).click()
  const dialog = page.getByRole('dialog', { name: 'Picture of the text' })
  // A link cannot be pressed in a picture, and hashtags do nothing there.
  const words = dialog.getByLabel('Text on the picture')
  expect(await words.inputValue()).toBe('Nobody reads the manual until the oven is on fire.')
  expect(await dialog.getByRole('button', { name: 'Story 9:16' }).count()).toBe(0)
  await words.fill('word '.repeat(700))
  await see(dialog.getByText('Too long for a picture. Leave some of it out.'))
  const add = dialog.getByRole('button', { name: 'Add the picture' })
  expect(await add.isDisabled()).toBe(true)
  await words.fill('Nobody reads the manual.')
  await dialog.getByRole('button', { name: 'Blue', exact: true }).click()
  await shot(page, 'text-picture')
  await add.click()
  await gone(dialog)
  await see(composer.getByText('Only on Instagram', { exact: true }))
  await gone(composer.getByRole('alert'))
  up.clear()
  await composer.getByRole('button', { name: 'Publish now' }).click()
  await gone(composer)
  const [post] = await c.ok('posts.list', { status: ['published', 'publishing', 'scheduled'] })
  const { media, targets } = await waitForPost(c, post.id, 'published')
  expect(targets).toHaveLength(4)
  expect(media).toMatchObject([
    {
      alt: 'Nobody reads the manual.',
      width: 1080,
      height: 1350,
      skip: ['x', 'facebook', 'bluesky'],
    },
  ])
  const [tweet] = up.find((x) => x.path === '/2/tweets')
  expect(tweet.body).toEqual({ text })
  // Blue, with white letters in the middle.
  const seen = await page.evaluate(async (src) => {
    const img = new Image()
    img.src = src
    await img.decode()
    const on = Object.assign(document.createElement('canvas'), { width: 1080, height: 1350 })
    const draw = on.getContext('2d')!
    draw.drawImage(img, 0, 0)
    const corner = [...draw.getImageData(5, 5, 1, 1).data]
    const middle = draw.getImageData(0, 455, 1080, 440).data
    let white = 0
    for (let i = 0; i < middle.length; i += 4) if (middle[i] > 240) white++
    return { corner, white: white / (middle.length / 4) }
  }, `/${media[0].path}`)
  expect(seen.corner[2]).toBeGreaterThan(220)
  expect(seen.corner[0]).toBeLessThan(60)
  expect(seen.white).toBeGreaterThan(0.05)
  expect(errors).toEqual([])
  await page.close()
}, 60_000)

test('a thread becomes a carousel on Instagram, one picture for each post of it', async () => {
  const c = await signIn(s, 'full', 'API')
  const [insta] = (await c.ok('channels.list')).filter((x: any) => x.look === 'instagram')
  const { id } = await c.ok('posts.save', {
    channels: ['x', insta.id],
    text: 'Three rules for good bread #bread',
    thread: ['Time does more than your hands. '.repeat(6), 'Steam for ten minutes.'],
    action: 'draft',
  })
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
  await login(page, 'write', 'Baker')
  await page.goto(`${s.base}?post=${id}`)
  await page.getByRole('button', { name: 'Make a picture of the text for Instagram' }).click()
  const dialog = page.getByRole('dialog', { name: 'Picture of the text' })
  await see(dialog.getByText('1 of 3'))
  await shot(page, 'carousel-first')
  await dialog.getByRole('button', { name: 'Next picture' }).click()
  await see(dialog.getByText('2 of 3'))
  await dialog.getByRole('button', { name: 'Sunset', exact: true }).click()
  await shot(page, 'carousel-second')
  // Each empty line starts another. Instagram takes twenty.
  const words = dialog.getByLabel('Text on the pictures')
  const before = await words.inputValue()
  await words.fill('Word\n\n'.repeat(21))
  await see(dialog.getByText('At most 20 pictures fit in the post.'))
  expect(await dialog.getByRole('button', { name: 'Add 21 pictures' }).isDisabled()).toBe(true)
  await words.fill(before)
  await dialog.getByRole('button', { name: 'Add 3 pictures' }).click()
  await gone(dialog)
  await until(
    async () => (await page.getByText('Only on Instagram', { exact: true }).count()) === 3,
  )
  // The words of one post of it, from the Library.
  const composer = page.getByRole('dialog').first()
  await composer.getByRole('button', { name: 'Library' }).first().click()
  await shot(page, 'carousel-library')
  await composer.getByRole('button', { name: 'Picture of text' }).click()
  // A colour of your own, kept for the next one. Letters turn dark on a light one.
  const own = dialog.getByLabel('Your own')
  await own.fill('#ffd400')
  await shot(page, 'carousel-own-colour')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await composer.getByRole('button', { name: 'Picture of text' }).click()
  const colour = await dialog.getByRole('img', { name: 'The picture' }).evaluate((c) => {
    const { data } = (c as HTMLCanvasElement).getContext('2d')!.getImageData(5, 5, 1, 1)
    return Array.from(data.slice(0, 3))
  })
  expect(colour).toEqual([255, 212, 0])
  const drawn = () =>
    dialog
      .getByRole('img', { name: 'The picture' })
      .evaluate((c) => (c as HTMLCanvasElement).toDataURL())
  const first = await drawn()
  await dialog.getByRole('button', { name: 'One picture' }).click()
  await until(async () => (await drawn()) !== first)
  await see(dialog.getByRole('button', { name: 'Add the picture' }))
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await composer.getByRole('button', { name: 'Save draft' }).click()
  await gone(composer)
  const { media } = await c.ok('posts.get', { id })
  expect(media).toMatchObject([
    { alt: 'Three rules for good bread', height: 1350, skip: ['x'] },
    { alt: expect.stringContaining('Time does more'), skip: ['x'] },
    { alt: 'Steam for ten minutes.', name: 'Steam for ten minutes.jpg', skip: ['x'] },
  ])
  expect(errors).toEqual([])
  await page.close()
}, 60_000)

test('a post of only words goes everywhere but Instagram with one press', async () => {
  const c = await signIn(s, 'full', 'API')
  const page = track(await browser.newPage(devices['iPhone 13']))
  await login(page, 'full', 'Phone')
  const composer = await composerWith(page, 'Words are enough')
  await see(composer.getByRole('alert'), 'Instagram needs a photo or video.')
  await shot(page, 'leave-out')
  await composer.getByRole('button', { name: 'Leave out Instagram', exact: true }).click()
  await gone(composer.getByRole('alert'))
  await see(composer.getByText('3 of 4 selected'))
  await composer.getByRole('button', { name: 'Publish now' }).click()
  await gone(composer)
  const all = await c.ok('posts.list', { status: ['published', 'publishing', 'scheduled'] })
  const post = all.find((p: any) => p.text === 'Words are enough')
  const { targets } = await waitForPost(c, post.id, 'published')
  expect(targets.map((t: any) => t.channelId).toSorted()).toEqual(['bluesky', 'facebook', 'x'])
  await page.close()
  // Not where no channel would be left, something else is wrong, or the text only needs a cut.
  const check = (channels: string[], more = {}) =>
    c.ok('posts.check', { channels, text: 'Words', action: 'now', ...more })
  const [insta] = (await c.ok('channels.list')).filter((x: any) => x.look === 'instagram')
  expect(await check([insta.id])).toMatchObject({ leaveOut: [] })
  expect(await check(['x', insta.id])).toMatchObject({ leaveOut: [insta.id] })
  expect(await check(['x', 'facebook'], { text: 'Word '.repeat(80) })).toMatchObject({
    problems: ['The X version is 120 characters too long.'],
    leaveOut: [],
  })
  // Discord goes out without the first comment that X takes.
  await connectDiscord(c)
  expect(
    await check(['x', 'discord'], { text: 'Word '.repeat(80), firstComment: 'More' }),
  ).toMatchObject({ problems: ['The X version is 120 characters too long.'], leaveOut: [] })
  await c.ok('channels.remove', { id: 'discord' })
  const poll = { options: ['One'], days: 1 }
  expect(await check(['x', insta.id], { poll })).toMatchObject({ leaveOut: [] })
})

test('on a phone, the words of a story become a picture as tall as the screen', async () => {
  const phone = { ...devices['iPhone 14'], defaultBrowserType: undefined }
  const page = track(await browser.newPage(phone))
  await login(page, 'full', 'Phone')
  const composer = await composerWith(page, 'Open on Sunday from nine.')
  await composer.getByRole('button', { name: 'Story' }).click()
  // The buttons at the bottom stay on top of the preview, whatever of it is behind them.
  const foot = (await composer.locator('.cm-foot').boundingBox())!
  await page.mouse.move(200, 300)
  await until(async () => {
    const head = (await composer.locator('.pvs-h').boundingBox())!
    if (Math.abs(head.y - foot.y) < 20) return true
    await page.mouse.wheel(0, head.y - foot.y)
  })
  const seen = await page.evaluate(
    ([x, y]) => !!document.elementFromPoint(x, y)?.closest('.cm-foot'),
    [foot.x + foot.width / 2, foot.y + 30],
  )
  expect(seen).toBe(true)
  await composer.getByRole('button', { name: 'Make a picture of the text' }).click()
  const dialog = page.getByRole('dialog', { name: 'Picture of the text' })
  const tall = dialog.getByRole('button', { name: 'Story 9:16' })
  expect(await tall.getAttribute('aria-pressed')).toBe('true')
  expect(
    (await dialog.getByRole('group', { name: 'Shape' }).boundingBox())!.height,
  ).toBeGreaterThan(28)
  await dialog.getByRole('button', { name: 'Sunset' }).click()
  await shot(page, 'text-picture-story')
  await dialog.getByRole('button', { name: 'Add the picture' }).click()
  await gone(dialog)
  await gone(composer.getByRole('alert'))
  await composer.getByRole('button', { name: 'Save draft' }).click()
  await gone(composer)
  const c = await signIn(s, 'full', 'Look')
  const [draft] = await c.ok('posts.list', { status: ['draft'], q: 'Open on Sunday' })
  const { media } = await c.ok('posts.get', { id: draft.id })
  expect(media).toMatchObject([{ width: 1080, height: 1920 }])
  expect(errors).toEqual([])
  await page.close()
}, 60_000)

test('the numbers in Analytics become a picture to post or keep', async () => {
  const c = await signIn(s, 'full', 'API')
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, 'full', 'Counter')
  await page.goto(`${s.base}analytics`)
  await page.getByRole('button', { name: 'Make a picture', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Picture of these numbers' })
  const title = dialog.getByLabel('Title')
  expect(await title.inputValue()).toBe('The last 30 days')
  await title.fill('word '.repeat(16))
  await see(dialog.getByText('Too long for a picture.'))
  await title.fill('My December')
  await dialog.getByLabel('Whose numbers').fill('@me')
  await shot(page, 'numbers-picture')
  // A number that says little stays off it.
  const posts = dialog.getByRole('button', { name: 'Posts', exact: true })
  await posts.click()
  expect(await posts.getAttribute('aria-pressed')).toBe('false')
  await dialog.getByRole('button', { name: 'Story 9:16' }).click()
  await dialog.getByRole('button', { name: 'Purple to magenta' }).click()
  await shot(page, 'numbers-picture-story')
  const file = page.waitForEvent('download')
  await dialog.getByRole('button', { name: 'Save the picture' }).click()
  expect((await file).suggestedFilename()).toBe('My December.jpg')
  await dialog.getByRole('button', { name: 'Post it' }).click()
  await gone(dialog)
  const composer = page.getByRole('dialog').filter({ hasText: 'New post' })
  await composer.locator('#cm-text').fill('What a month')
  await composer.getByRole('button', { name: 'Save draft' }).click()
  await gone(composer)
  const [draft] = await c.ok('posts.list', { status: ['draft'], q: 'What a month' })
  const { media } = await c.ok('posts.get', { id: draft.id })
  expect(media).toMatchObject([{ width: 1080, height: 1920 }])
  expect(media[0].alt).toStartWith('My December, @me: Impressions ')
  expect(media[0].alt).not.toContain('Posts')
  expect(errors).toEqual([])
  await page.close()
}, 60_000)

test('someone who only looks can keep the picture of the numbers, not post it', async () => {
  const page = track(await browser.newPage(devices['iPhone 13']))
  await login(page, 'read', 'Guest')
  await page.goto(`${s.base}analytics`)
  await page.getByRole('button', { name: 'Make a picture', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Picture of these numbers' })
  await see(dialog.getByRole('button', { name: 'Save the picture' }))
  await shot(page, 'numbers-picture-phone')
  expect(await dialog.getByRole('button', { name: 'Post it' }).count()).toBe(0)
  await page.close()
})
