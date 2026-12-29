// A PDF, such as a carousel made in Canva: each of its pages goes up as a photo.
import { describe, expect, test } from 'bun:test'

import { browser, errors, login, openBrowser, s, see, shot, track, up } from './browser'
import { connectAll, connectLinkedIn, signIn, until } from './harness'

openBrowser()

/** A PDF of coloured pages, w x h points each, with a few words on each. */
function pdf(pages: [w: number, h: number, rgb: string, words: string][]) {
  const kids = pages.map((_, i) => `${3 + i * 2} 0 R`).join(' ')
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${pages.length} /Kids [${kids}] >>`,
    ...pages.flatMap(([w, h, rgb, words], i) => {
      const draw = `${rgb} rg 0 0 ${w} ${h} re f 1 1 1 rg BT /F 24 Tf 20 40 Td (${words}) Tj ET`
      return [
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Resources << /Font << /F << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >> >> /Contents ${4 + i * 2} 0 R >>`,
        `<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`,
      ]
    }),
  ]
  const at: number[] = []
  let out = '%PDF-1.4\n'
  for (const [i, o] of objects.entries()) {
    at.push(out.length)
    out += `${i + 1} 0 obj\n${o}\nendobj\n`
  }
  const rows = at.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('')
  const n = objects.length + 1
  return Buffer.from(
    `${out}xref\n0 ${n}\n0000000000 65535 f \n${rows}trailer << /Size ${n} /Root 1 0 R >>\nstartxref\n${out.length}\n%%EOF`,
  )
}
const file = (name: string, buffer: Buffer) => ({ name, mimeType: 'application/pdf', buffer })
const deck = file(
  'My deck.pdf',
  pdf([
    [540, 675, '1 0 0', 'Start small'],
    [540, 675, '0 0 1', 'Ask early'],
    [675, 540, '0 0.5 0', 'Rest'],
  ]),
)

/** An empty page behind the password "secret". */
const LOCKED = Buffer.from(
  'JVBERi0xLjMKJeLjz9MKMSAwIG9iago8PAovUHJvZHVjZXIgPGFiNjNkODIxMTE+Cj4+CmVuZG9iagoyIDAgb2JqCjw8Ci9UeXBlIC9QYWdlcwovQ291bnQgMQovS2lkcyBbIDQgMCBSIF0KPj4KZW5kb2JqCjMgMCBvYmoKPDwKL1R5cGUgL0NhdGFsb2cKL1BhZ2VzIDIgMCBSCj4+CmVuZG9iago0IDAgb2JqCjw8Ci9UeXBlIC9QYWdlCi9SZXNvdXJjZXMgPDwKPj4KL01lZGlhQm94IFsgMC4wIDAuMCAyMDAgMjAwIF0KL1BhcmVudCAyIDAgUgo+PgplbmRvYmoKNSAwIG9iago8PAovViAyCi9SIDMKL0xlbmd0aCAxMjgKL1AgNDI5NDk2NzI5MgovRmlsdGVyIC9TdGFuZGFyZAovTyA8MGU1MjI5MjVhM2U0ZTg3NGMzY2ZhY2JlZjUxMWE3M2FjNGVjMmJkODY1ZGNkM2Q0NjI3NjE0OTE3YWJmZDdlND4KL1UgPDk1N2M0M2M2NTcyYmU3ZjM2ZTE2YWVmMzJiYTBlZGI4MjhiZjRlNWU0ZTc1OGE0MTY0MDA0ZTU2ZmZmYTAxMDg+Cj4+CmVuZG9iagp4cmVmCjAgNgowMDAwMDAwMDAwIDY1NTM1IGYgCjAwMDAwMDAwMTUgMDAwMDAgbiAKMDAwMDAwMDA1OSAwMDAwMCBuIAowMDAwMDAwMTE4IDAwMDAwIG4gCjAwMDAwMDAxNjcgMDAwMDAgbiAKMDAwMDAwMDI2MSAwMDAwMCBuIAp0cmFpbGVyCjw8Ci9TaXplIDYKL1Jvb3QgMyAwIFIKL0luZm8gMSAwIFIKL0lEIFsgPDM1Mzk2MzMyMzA2MjYyNjE2NTYzMzgzMjY1MzE2MjM1NjMzNjMzNjM2MTYyNjU2NjM1NjE2NjYxNjU2NjMxMzE+IDwzNTM5NjMzMjMwNjI2MjYxNjU2MzM4MzI2NTMxNjIzNTYzMzYzMzYzNjE2MjY1NjYzNTYxNjY2MTY1NjYzMTMxPiBdCi9FbmNyeXB0IDUgMCBSCj4+CnN0YXJ0eHJlZgo0NzYKJSVFT0YK',
  'base64',
)

describe('adding a PDF', () => {
  test('its pages become photos in order, and a carousel on LinkedIn', async () => {
    const c = await signIn(s, 'full', 'Laptop')
    await connectAll(c)
    await connectLinkedIn(c)
    await c.ok('settings.finishSetup')
    const page = track(await browser.newPage())
    await login(page, 'write', 'Notebook')
    await page.getByRole('button', { name: 'New post' }).first().click()
    await page.locator('#cm-text').fill('Three things I learned')
    await page.locator('input[type=file]').first().setInputFiles(deck)
    await see(page.getByRole('dialog').getByText('Carousel on LinkedIn').first())
    await shot(page, 'pdf')
    expect(await page.getByRole('dialog').locator('img.thumb').count()).toBe(3)
    const files = await c.ok('media.list', {})
    expect(files.items.map((m: any) => [m.name, m.width, m.height]).toSorted()).toEqual([
      ['My deck 1.jpg', 1638, 2048],
      ['My deck 2.jpg', 1638, 2048],
      ['My deck 3.jpg', 2048, 1638],
    ])
    await page.getByRole('button', { name: 'Save draft' }).click()
    const [p] = await until(async () => {
      const x = await c.ok<any[]>('posts.list', { status: ['draft'] })
      return x.length > 0 && x
    })
    expect(p.carousel).toBe(true)
    expect(p.media.map((m: any) => m.name)).toEqual([
      'My deck 1.jpg',
      'My deck 2.jpg',
      'My deck 3.jpg',
    ])
    // The words on a page are its alt text.
    expect(p.media.map((m: any) => m.alt)).toEqual(['Start small', 'Ask early', 'Rest'])
    await page.close()
  })

  test('in Media too; one that is no PDF says so and the rest still go up', async () => {
    const c = await signIn(s, 'full', 'Laptop')
    const page = track(await browser.newPage())
    await login(page, 'write', 'Notebook')
    await page.goto(s.base + 'media')
    await page
      .locator('input[type=file]')
      .first()
      .setInputFiles([
        file('broken.pdf', Buffer.from('Not a PDF at all')),
        file('one.pdf', pdf([[200, 100, '0 0 0', 'One']])),
      ])
    await see(page.locator('.toast'), 'broken.pdf is not a PDF we can read.')
    await see(page.getByText('one 1.jpg').first())
    const { items } = await c.ok('media.list', {})
    expect(items.filter((m: any) => /^(broken|one)/.test(m.name))).toHaveLength(1)
    // Nor one that cannot be opened, or a whole book.
    const pages = Array.from({ length: 101 }, () => [20, 20, '0 0 0', ''] as const)
    for (const [name, bytes, why] of [
      ['locked.pdf', LOCKED, 'is locked with a password.'],
      ['book.pdf', pdf(pages.map((x) => [...x])), 'has more than 100 pages.'],
    ] as const) {
      await page
        .locator('input[type=file]')
        .first()
        .setInputFiles([file(name, bytes)])
      await see(page.locator('.toast', { hasText: name }), why)
    }
    await page.close()
  })

  test('with no connection it says so, and works once there is one', async () => {
    const page = await browser.newPage()
    await login(page, 'write', 'On a train')
    await page.goto(s.base + 'media')
    const add = () =>
      page
        .locator('input[type=file]')
        .first()
        .setInputFiles([file('train.pdf', pdf([[200, 100, '0 0 0', 'Train']]))])
    await page.route('**/pdf.worker.min.mjs', (r) => r.abort())
    await add()
    await see(page.locator('.toast'), "Can't reach Wingpost")
    await page.unroute('**/pdf.worker.min.mjs')
    await add()
    await see(page.getByText('train 1.jpg').first())
    await page.close()
  })

  test('no errors in the browser console', () => {
    expect(errors).toEqual([])
  })

  test('one on another site is added by its link', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    up.state.listed['/My%20deck.pdf'] = deck.buffer
    const page = track(await browser.newPage())
    await login(page, 'full', 'By link')
    await page.goto(s.base + 'media')
    const box = page.getByRole('searchbox', { name: 'Find files' })
    await box.fill('https://files.example/My%20deck.pdf')
    await page.getByRole('button', { name: 'Add the file at this link' }).click()
    await see(page.locator('.toast'), 'Added 3 files')
    await until(async () => (await box.inputValue()) === '')
    expect(errors).toEqual([])
    await page.close()
  })
})
