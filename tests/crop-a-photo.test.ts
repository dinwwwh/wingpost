// A photo of the wrong shape for a platform is cropped in Wingpost.
import { expect, test } from 'bun:test'

import type { Page } from 'playwright'

import { browser, errors, gone, login, openBrowser, s, see, shot, track } from './browser'
import { connectAll, connectInstagramFb, FILM, signIn, until, upload } from './harness'

openBrowser()

/** A tall photo, as a phone's screenshot: a red, a green and a blue band from the top, 650 each.
 * Or a wide one: the bands go from the left. */
async function bands(type: 'image/png' | 'image/jpeg', wide = false) {
  const page = await browser.newPage()
  const data = await page.evaluate(
    ([type, wide]) => {
      const c = document.createElement('canvas')
      c.width = wide ? 1950 : 900
      c.height = wide ? 900 : 1950
      const draw = c.getContext('2d')!
      for (const [i, color] of ['#f00', '#0f0', '#00f'].entries()) {
        draw.fillStyle = color
        if (wide) draw.fillRect(i * 650, 0, 650, 900)
        else draw.fillRect(0, i * 650, 900, 650)
      }
      return c.toDataURL(type).split(',')[1]
    },
    [type, wide] as const,
  )
  await page.close()
  return Buffer.from(data, 'base64')
}

/** The colours of a photo at these spots, once it is made this small. */
async function colorsOf(page: Page, file: Response, [w, h]: number[], spots: number[][]) {
  const small = await new Bun.Image(await file.bytes()).resize(w, h).png().bytes()
  return page.evaluate(
    async ({ png, w, h, spots }) => {
      const img = await createImageBitmap(new Blob([Uint8Array.from(png)]))
      const draw = new OffscreenCanvas(w, h).getContext('2d')!
      draw.drawImage(img, 0, 0)
      return spots.map(([x, y]) => draw.getImageData(x, y, 1, 1).data.slice(0, 3).join())
    },
    { png: [...small], w, h, spots },
  )
}

test('a photo too tall for Instagram is cropped in the post: pick a shape and the part to keep', async () => {
  const c = await signIn(s, 'full', 'API')
  await c.ok('settings.finishSetup')
  await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
  await connectInstagramFb(c)
  // Made with AI, its file says: so is a part of it.
  const ai = Buffer.concat([await bands('image/png'), Buffer.from('/trainedAlgorithmicMedia')])
  const shotOf = await upload(c, ai, 'screen.png', 'Our new home page')
  const film = await upload(c, FILM, 'film.mp4')
  const post = await c.ok('posts.save', {
    channels: ['instagram-fb'],
    text: 'Look',
    media: [{ id: film.id }, { id: shotOf.id }],
    action: 'draft',
  })
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, 'full', 'Cropper')
  await page.goto(`${s.base}?post=${post.id}`)
  const composer = page.getByRole('dialog').filter({ hasText: 'Edit draft' })
  await see(composer.getByRole('alert'), 'screen.png is too tall for Instagram')
  await shot(page, 'crop-composer')
  expect(await composer.getByRole('button', { name: 'Crop film.mp4' }).count()).toBe(0)
  await composer.getByRole('button', { name: 'Crop screen.png' }).click()
  const dialog = page.getByRole('dialog', { name: 'Crop photo' })
  // The shape nearest to the photo that Instagram takes.
  const tall = dialog.getByRole('button', { name: 'Tall 3:4' })
  await see(dialog.locator('[aria-pressed=true]', { hasText: 'Tall 3:4' }))
  expect(await tall.getAttribute('aria-pressed')).toBe('true')
  // Dragged up, the photo shows more of its end; the slider says so and takes the rest.
  const part = dialog.getByLabel('Part to keep')
  const pic = (await dialog.locator('.crop img').boundingBox())!
  await page.mouse.move(pic.x + 50, pic.y + 200)
  await page.mouse.down()
  await page.mouse.move(pic.x + 50, pic.y + 150, { steps: 5 })
  await page.mouse.up()
  expect(Number(await part.inputValue())).toBeGreaterThan(55)
  await shot(page, 'crop')
  await part.press('End')
  await dialog.getByRole('button', { name: 'Crop', exact: true }).click()
  await gone(dialog)
  await see(composer.locator('.mname', { hasText: 'screen cropped.png' }))
  await gone(composer.getByRole('alert'))
  await composer.getByRole('button', { name: 'Save draft' }).click()
  await gone(composer)

  const { media } = await c.ok('posts.get', { id: post.id })
  expect(media.map((m: any) => m.name)).toEqual(['film.mp4', 'screen cropped.png'])
  expect(media[1]).toMatchObject({ width: 900, height: 1200, alt: 'Our new home page', ai: true })
  // Its last 1200 rows: 550 of the green band, then the blue one.
  const colors = await colorsOf(
    page,
    await c.fetch(media[1].path),
    [9, 12],
    [1, 4, 7, 10].map((y) => [4, y]),
  )
  expect(colors).toEqual(['0,255,0', '0,255,0', '0,0,255', '0,0,255'])
  await page.close()
})

test('a photo in Media is cropped to a new file, and the whole photo stays', async () => {
  const c = await signIn(s, 'full', 'API')
  await c.ok('settings.finishSetup')
  await connectAll(c)
  await upload(c, await bands('image/jpeg'), 'poster.jpg')
  const gif = Buffer.from('R0lGODlhAQABAIAAAP///wAAACwAAAAAAQABAAACAkQBADs=', 'base64')
  await upload(c, gif, 'wave.gif')
  const page = track(await browser.newPage({ viewport: { width: 390, height: 800 } }))
  await login(page, 'full', 'Phone')
  await page.goto(`${s.base}media`)
  const details = page.getByRole('complementary', { name: 'File details' })
  // A GIF would stop moving.
  await page.locator('.mtile', { hasText: 'wave.gif' }).click()
  await see(details.getByRole('heading', { name: 'wave.gif' }))
  expect(await details.getByRole('button', { name: 'Crop' }).count()).toBe(0)
  await page.getByRole('button', { name: 'All files' }).click()
  await page.locator('.mtile', { hasText: 'poster.jpg' }).click()
  await see(details.getByRole('heading', { name: 'poster.jpg' }))
  await details.getByRole('button', { name: 'Crop' }).click()
  const dialog = page.getByRole('dialog', { name: 'Crop photo' })
  // What is shown is what is kept: every shape fits the phone, in its own proportions.
  const shape = async () => {
    const b = (await dialog.locator('.crop img').boundingBox())!
    return b.width / b.height
  }
  await dialog.getByRole('button', { name: 'Wide 16:9' }).click()
  expect(await shape()).toBeCloseTo(16 / 9, 1)
  await dialog.getByRole('button', { name: 'Square' }).click()
  expect(await shape()).toBeCloseTo(1, 1)
  await shot(page, 'crop-phone')
  await dialog.getByRole('button', { name: 'Crop', exact: true }).click()
  await gone(dialog)
  await see(details.getByRole('heading', { name: 'poster cropped.jpg' }))
  await see(details, '900 × 900')
  await page.getByRole('button', { name: 'All files' }).click()
  await see(page.locator('.mtile', { hasText: 'poster.jpg' }))
  await page.close()
})

test('a wide photo starts at 16:9 and is dragged sideways', async () => {
  const c = await signIn(s, 'full', 'API')
  await c.ok('settings.finishSetup')
  await connectAll(c)
  await upload(c, await bands('image/jpeg', true), 'banner.jpg')
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, 'full', 'Wide')
  await page.goto(`${s.base}media`)
  await page.locator('.mtile', { hasText: 'banner.jpg' }).click()
  await page.getByRole('button', { name: 'Crop', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Crop photo' })
  await see(dialog.locator('[aria-pressed=true]', { hasText: 'Wide 16:9' }))
  const part = dialog.getByLabel('Part to keep')
  const pic = (await dialog.locator('.crop img').boundingBox())!
  const [x, y] = [pic.x + 100, pic.y + 50]
  await page.mouse.move(x, y)
  await page.mouse.down()
  // Up or down there is nothing more of it.
  await page.mouse.move(x, y + 30)
  expect(await part.inputValue()).toBe('50')
  await page.mouse.move(x + 200, y + 30, { steps: 5 })
  await page.mouse.up()
  await until(async () => (await part.inputValue()) === '0')
  // Closed while it is on its way, it changes nothing.
  const crop = dialog.getByRole('button', { name: 'Crop', exact: true })
  let asked!: () => void
  const sent = new Promise<void>((ok) => (asked = ok))
  let answer!: () => void
  const late = new Promise<void>((ok) => (answer = ok))
  await page.route('**/api/media?*', async (r) => {
    asked()
    await late
    await r.continue().catch(() => {})
  })
  await crop.click()
  await sent
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await gone(dialog)
  answer()
  await page.unroute('**/api/media?*')
  const details = page.getByRole('complementary', { name: 'File details' })
  await see(details.getByRole('heading', { name: 'banner.jpg' }))
  await details.getByRole('button', { name: 'Crop' }).click()
  await dialog.getByLabel('Part to keep').press('Home')
  await crop.click()
  await gone(dialog)
  await see(details, '1600 × 900')
  expect(await page.locator('.mtile', { hasText: 'banner cropped' }).count()).toBe(1)
  await page.close()
})

test('no errors in the browser console', () => expect(errors).toEqual([]))

test('a photo is kept whole, with white edges to fit the shape', async () => {
  const c = await signIn(s, 'full', 'API')
  await c.ok('settings.finishSetup')
  await upload(c, await bands('image/png', true), 'chart.png', 'Sales by month')
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, 'full', 'Edges')
  await page.goto(`${s.base}media`)
  await page.locator('.mtile', { hasText: 'chart.png' }).click()
  const details = page.getByRole('complementary', { name: 'File details' })
  await details.getByRole('button', { name: 'Crop' }).click()
  const dialog = page.getByRole('dialog', { name: 'Crop photo' })
  await dialog.getByRole('button', { name: 'Square' }).click()
  await dialog.getByLabel('Part to keep').fill('0')
  await dialog.getByRole('button', { name: 'Keep it all, with white edges' }).click()
  // In the middle, as it is saved, whatever part was picked before.
  expect(await dialog.locator('.crop img').evaluate((x) => x.style.objectPosition)).toBe('50% 50%')
  // There is no part to choose.
  expect(await dialog.getByLabel('Part to keep').count()).toBe(0)
  await shot(page, 'crop-edges')
  await dialog.getByRole('button', { name: 'Add white edges' }).click()
  await gone(dialog)
  await see(details.getByRole('heading', { name: 'chart with edges.png' }))
  await see(details, '1950 × 1950')
  const made = (await c.ok('media.list')).items.find((m: any) => m.name === 'chart with edges.png')
  expect(made.alt).toBe('Sales by month')
  const spots = [
    [7, 1],
    [1, 7],
    [7, 7],
    [13, 7],
    [7, 13],
  ]
  const colors = await colorsOf(page, await c.fetch(made.path), [15, 15], spots)
  expect(colors).toEqual(['255,255,255', '255,0,0', '0,255,0', '0,0,255', '255,255,255'])
  await page.close()
})

test('a browser that hides pictures from websites says so, and does not add noise', async () => {
  const c = await signIn(s, 'full', 'API')
  await c.ok('settings.finishSetup')
  await upload(c, await bands('image/png'), 'hidden.png')
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  // As LibreWolf and Tor do to every canvas.
  await page.addInitScript(() => {
    const read = CanvasRenderingContext2D.prototype.getImageData
    CanvasRenderingContext2D.prototype.getImageData = function (...at) {
      const seen = read.apply(this, at)
      crypto.getRandomValues(seen.data)
      return seen
    }
  })
  await login(page, 'full', 'LibreWolf')
  await page.goto(`${s.base}media`)
  await page.locator('.mtile', { hasText: 'hidden.png' }).click()
  await page.getByRole('button', { name: 'Crop', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Crop photo' })
  await dialog.getByRole('button', { name: 'Crop', exact: true }).click()
  await see(page.getByText('Your browser does not let websites read pictures'))
  const files = await c.ok('media.list', {})
  expect(files.items.filter((m: any) => m.name.startsWith('hidden'))).toHaveLength(1)
  await page.close()
})
