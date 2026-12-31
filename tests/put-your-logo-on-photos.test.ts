// Your logo in a corner of the photos of a post.
import { expect, test } from 'bun:test'

import { browser, errors, gone, login, openBrowser, s, see, shot, track } from './browser'
import { connectAll, FILM, signIn, upload } from './harness'

openBrowser()

/** A picture of one colour. */
async function plain(color: string, w: number, h: number) {
  const page = await browser.newPage()
  const data = await page.evaluate(
    ([color, w, h]) => {
      const c = document.createElement('canvas')
      c.width = w
      c.height = h
      const on = c.getContext('2d')!
      on.fillStyle = color
      on.fillRect(0, 0, c.width, c.height)
      return c.toDataURL('image/png').split(',')[1]
    },
    [color, w, h] as const,
  )
  await page.close()
  return Buffer.from(data, 'base64')
}

test('your logo goes on every photo of a post, in the corner and size you pick', async () => {
  const c = await signIn(s, 'full', 'API')
  await c.ok('settings.finishSetup')
  await connectAll(c)
  const [wide, tall] = await Promise.all([
    upload(c, await plain('#0f0', 1200, 800), 'wide.png', 'Our bread'),
    upload(c, await plain('#0f0', 800, 1200), 'tall.png'),
  ])
  const film = await upload(c, FILM, 'film.mp4')
  const { id } = await c.ok('posts.save', {
    channels: ['facebook', 'x'],
    text: 'Fresh',
    media: [{ id: wide.id, skip: ['x'] }, { id: tall.id }, { id: film.id }],
    action: 'draft',
  })
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
  await login(page, 'write', 'Baker')
  await page.goto(`${s.base}?post=${id}`)
  const composer = page.getByRole('dialog').filter({ hasText: 'Edit draft' })
  await see(composer.locator('.mname', { hasText: 'wide.png' }))
  // Nothing to put on without a logo.
  const add = composer.getByRole('button', { name: 'Add your logo' })
  expect(await add.count()).toBe(0)
  await c.ok('settings.setLogo', { picture: (await plain('#f00', 200, 200)).toString('base64') })
  await page.goto(`${s.base}?post=${id}`)
  await add.click()
  const dialog = page.getByRole('dialog', { name: 'Add your logo' })
  await dialog.getByRole('button', { name: 'Top left' }).click()
  await dialog.getByRole('button', { name: 'Large' }).click()
  await see(dialog.getByRole('img', { name: 'wide.png with your logo, top left' }))
  await shot(page, 'logo-on')
  await dialog.getByRole('button', { name: 'Put it on 2 photos' }).click()
  await gone(dialog)
  // Undone, and put on again as it was.
  await page.getByRole('button', { name: 'Undo' }).click()
  await see(composer.locator('.mname', { hasText: /^tall\.png$/ }))
  await add.click()
  await see(dialog.locator('[aria-pressed=true]', { hasText: 'Top left' }))
  await dialog.getByRole('button', { name: 'Put it on 2 photos' }).click()
  await gone(dialog)
  await see(composer.locator('.mname', { hasText: 'wide with logo.png' }))
  // Each has it now.
  await gone(add)
  await shot(page, 'logo-on-post')
  await composer.getByRole('button', { name: 'Save draft' }).click()
  await gone(composer)

  const { media } = await c.ok('posts.get', { id })
  expect(media.map((m: any) => [m.name, m.width, m.height, m.alt ?? '', m.skip ?? []])).toEqual([
    ['wide with logo.png', 1200, 800, 'Our bread', ['x']],
    ['tall with logo.png', 800, 1200, '', []],
    ['film.mp4', film.width, film.height, '', []],
  ])
  for (const m of media.slice(0, 2)) {
    const png = await (await c.fetch(m.path)).bytes()
    const at = await page.evaluate(
      async ([png, w, h]) => {
        const on = new OffscreenCanvas(w as number, h as number).getContext('2d')!
        on.drawImage(await createImageBitmap(new Blob([Uint8Array.from(png as number[])])), 0, 0)
        const spots = [
          [10, 10],
          [100, 100],
          [(w as number) - 100, (h as number) - 100],
        ]
        return spots.map(([x, y]) => on.getImageData(x, y, 1, 1).data.slice(0, 3).join())
      },
      [[...png], m.width, m.height] as const,
    )
    expect(at).toEqual(['0,255,0', '255,0,0', '0,255,0'])
  }
  await page.close()
  expect(errors).toEqual([])
})
