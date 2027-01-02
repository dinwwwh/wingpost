// The Media page and files in the composer: added, found, given alt text and covers, deleted.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { join } from 'node:path'

import type { Browser, Page, Route } from 'playwright'

import {
  alsoAt,
  browser,
  errors,
  gone,
  launch,
  login,
  openBrowser,
  s,
  see,
  shot,
  T,
  track,
  up,
} from './browser'
import {
  connectAll,
  connectInstagram,
  connectZernio,
  FILM,
  mcpClient,
  mp4,
  photo,
  PNG,
  proxyTo,
  sendStill,
  type Server,
  serverDb,
  signIn,
  startServer,
  tmp,
  until,
  upload,
  uploadPng,
  waitForPost,
} from './harness'
import { startUpstream } from './upstream'

openBrowser()

/** A 64 x 48 JPEG in the four inks of print (CMYK). */
const FOR_PRINT = Buffer.from(
  '/9j/7gAOQWRvYmUAZAAAAAAA/9sAQwANCQoLCggNCwoLDg4NDxMgFRMSEhMnHB4XIC4pMTAuKS0sMzpKPjM2RjcsLUBXQUZMTlJTUjI+WmFaUGBKUVJP/8AAFAgAMABABEMRAE0RAFkRAEsRAP/EABcAAQEBAQAAAAAAAAAAAAAAAAAGBQf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oADgRDAE0AWQBLAAA/AOnMBIK8AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAH/2Q==',
  'base64',
)
/** A 16 x 12 AVIF, its left half see-through and its right half red. */
const AVIF = Buffer.from(
  'AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUIAAAGGbWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAAAAAAAOcGl0bQAAAAAAAQAAACxpbG9jAAAAAEQAAAIAAQAAAAEAAAHEAAAAKQACAAAAAQAAAa4AAAAWAAAAQmlpbmYAAAAAAAIAAAAaaW5mZQIAAAAAAQAAYXYwMUNvbG9yAAAAABppbmZlAgAAAAACAABhdjAxQWxwaGEAAAAAGmlyZWYAAAAAAAAADmF1eGwAAgABAAEAAADDaXBycAAAAJ1pcGNvAAAAFGlzcGUAAAAAAAAAEAAAAAwAAAAQcGl4aQAAAAADCAgIAAAADGF2MUOBAAwAAAAAE2NvbHJuY2x4AAEADQAGgAAAAA5waXhpAAAAAAEIAAAADGF2MUOBABwAAAAAOGF1eEMAAAAAdXJuOm1wZWc6bXBlZ0I6Y2ljcDpzeXN0ZW1zOmF1eGlsaWFyeTphbHBoYQAAAAAeaXBtYQAAAAAAAAACAAEEAQKDBAACBAEFhgcAAABHbWRhdBIACgUYDP7YVDILRgAKKFA2i99WgVwSAAoJGAz+2iAhoNCAMhpGUeHhiGHnnnmgACCiTELgDiyKL9QbQpP2AQ==',
  'base64',
)
describe('the Media page', () => {
  test('a file is found by its name, its alt text or a post it is in, in Media and in the composer', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectAll(c)
    const made = [
      await uploadPng(c, 'IMG_1.png', 'Cà phê on a table'),
      await uploadPng(c, 'IMG_2.png', 'A blue door'),
    ]
    const post = await c.ok('posts.save', {
      channels: ['x'],
      text: 'Grand opening on Saturday',
      media: [{ id: made[1].id }],
      action: 'draft',
    })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Files')
    await page.goto(s.base + 'media')
    const box = page.getByRole('searchbox', { name: 'Find files' })
    const tiles = page.locator('.mtile')
    await see(tiles, 'IMG_1.png')
    await box.fill('ca phe')
    await until(async () => (await tiles.count()) === 1)
    await see(tiles, 'IMG_1.png')
    await see(page.getByRole('button', { name: /^Images/ }), 'Images 1')
    await box.fill('img_2')
    await see(tiles, 'IMG_2.png')
    await shot(page, '08b-media-find')
    await box.fill('nothing like it')
    await see(page.locator('.empty'), 'No file here has these words.')
    await box.fill('grand opening')
    await see(tiles, 'IMG_2.png')
    expect(await tiles.count()).toBe(1)

    await page.getByRole('button', { name: 'New post' }).first().click()
    await page.getByRole('button', { name: 'Library' }).click()
    await see(page.locator('.lib-item'), 'IMG_1.png')
    await shot(page, '08c-composer-library')
    await page.setViewportSize({ width: 390, height: 844 })
    await shot(page, '08d-phone-composer-library')
    await page.locator('.lib').getByRole('searchbox', { name: 'Find files' }).fill('door')
    await until(async () => (await page.locator('.lib-item').count()) === 1)
    await page.locator('.lib-item').click()
    await see(page.locator('.mitem'), 'IMG_2.png')
    await page.close()
    await c.ok('posts.remove', { id: post.id })
    for (const m of made) await c.ok('media.remove', { id: m.id })
  })

  test('a photo or video is added by its link, in Media and to a post', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    up.state.feeds['/film.mp4'] = Buffer.from(FILM)
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Links')
    await page.goto(s.base + 'media')
    const box = page.getByRole('searchbox', { name: 'Find files' })
    const byLink = page.getByRole('button', { name: 'Add the file at this link' })
    const drive = (id: string) => `https://drive.google.com/file/d/${id}/view?usp=sharing`
    await box.fill(drive('private'))
    await byLink.click()
    await see(page.locator('.toast'), 'Is it shared with anyone who has the link?')
    // Still there, to try again.
    expect(await box.inputValue()).toBe(drive('private'))
    await shot(page, 'media-link')
    // An iPhone photo (HEIC) there becomes a JPEG, as one from this device does. Damaged, it says so.
    const photo = await Bun.file(join(import.meta.dir, 'iphone-photo.heic')).bytes()
    up.state.listed['/IMG_8.HEIC'] = photo.slice(0, 200)
    up.state.listed['/IMG_9.HEIC'] = photo
    await box.fill('https://files.example/IMG_8.HEIC')
    await byLink.click()
    await see(page.locator('.toast'), 'IMG_8.HEIC is an iPhone photo (HEIC).')
    expect(await box.inputValue()).toBe('https://files.example/IMG_8.HEIC')
    await box.fill('https://files.example/IMG_9.HEIC')
    await byLink.click()
    // The next link, put there before that one is in, stays.
    await box.fill(` ${drive('shared1')} `)
    await see(page.locator('.toast'), 'Added IMG_9.jpg')
    await byLink.click()
    await see(page.locator('.toast'), 'Added Beach.png')
    await see(page.locator('.mtile-on'), 'Beach.png')
    await until(async () => (await box.inputValue()) === '')

    await page.getByRole('button', { name: 'New post' }).first().click()
    await page.getByRole('textbox', { name: 'Post text' }).fill('At the sea')
    await page.getByRole('button', { name: 'Library' }).click()
    const lib = page.locator('.lib')
    await lib.getByRole('searchbox', { name: 'Find files' }).fill('https://files.example/film.mp4')
    await shot(page, 'composer-link')
    await page.setViewportSize({ width: 390, height: 844 })
    await shot(page, 'phone-composer-link')
    // Until the file is in, the post cannot be saved without it.
    let go = () => {}
    const held = new Promise<void>((ok) => (go = ok))
    await page.route('**/media/fromLink', (r) => held.then(() => r.continue()))
    await lib.getByRole('button', { name: 'Add the file at this link' }).click()
    await see(lib.getByRole('button', { name: 'Adding the file…' }))
    const save = page.getByRole('button', { name: 'Save draft' })
    expect(await save.isDisabled()).toBe(true)
    go()
    await see(page.locator('.mitem'), 'film.mp4')
    await until(() => save.isEnabled())
    await save.click()
    await see(page.locator('.toast'), 'draft')
    const [post] = await c.ok('posts.list', { q: 'At the sea' })
    // It has a cover, as an uploaded one does.
    expect(post.media).toMatchObject([{ name: 'film.mp4', cover: expect.any(Number) }])
    await page.close()

    // Someone who can only read is not offered it.
    const reader = track(await browser.newPage())
    await login(reader, 'read', 'Reader')
    await reader.goto(s.base + 'media')
    await reader.getByRole('searchbox', { name: 'Find files' }).fill(drive('shared1'))
    await see(reader.locator('.empty'), 'No file here has these words.')
    expect(await reader.getByRole('button', { name: 'Add the file at this link' }).count()).toBe(0)
    await reader.close()
    await c.ok('posts.remove', { id: post.id })
    for (const m of (await c.ok('media.list')).items)
      if (['Beach.png', 'film.mp4'].includes(m.name)) await c.ok('media.remove', { id: m.id })
  })

  test('the link of a shared folder or album adds the photos in it', async () => {
    const c = await signIn(s, 'full', 'API')
    await connectAll(c)
    await c.ok('settings.finishSetup')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Folders')
    for (const m of (await c.ok('media.list')).items) await c.ok('media.remove', { id: m.id })
    await page.goto(s.base + 'media')
    const box = page.getByRole('searchbox', { name: 'Find files' })
    const byLink = page.getByRole('button', { name: 'Add the file at this link' })
    up.state.folders.weeks = [
      ['week1', 'Week 1', 'folder'],
      ['shared1', 'Beach.png', 'image/png'],
    ]
    up.state.folders.week1 = [['shared4', 'Photo', 'image/png']]
    for (const [link, names] of [
      // By their names, as a folder shows them: 2 is before 10. Other files stay there.
      ['https://drive.google.com/drive/folders/spring?usp=sharing', ['plain.png', 'Beach.png']],
      // What the folders in it hold too.
      ['https://drive.google.com/drive/folders/weeks', ['plain.png', 'Beach.png']],
      ['https://photos.app.goo.gl/Album', ['cake.jpg', 'party.mov']],
      ['https://www.icloud.com/sharedalbum/#B0Spring', ['Beach.png', 'Waves.mp4']],
      ['https://photos.icloud.com/shared/album/0aSpring-27/', ['Bún 1.jpg', 'IMG_2.jpg']],
      ['https://photos.example/share/Agm8-album', ['Bún 1.png', 'Bún 2.png']],
      ['https://cloud.example/index.php/s/Fo1derF0rSpring', ['a.png', 'Old%20/b.png']],
      [
        'https://cloud.example/s/Fo1derF0rSpring?path=%2FSpring',
        ['Spring/2.png', 'Spring/10.png', 'Spring/Bún & tea.png', 'Spring/Old%20/b.png'],
      ],
    ] as const) {
      await box.fill(link)
      await byLink.click()
      await see(page.locator('.toast'), `Added ${names.length} files`)
      // Nothing is said of hidden or deleted ones.
      expect(await page.locator('.toast').count()).toBe(1)
      const { items } = await c.ok('media.list')
      expect(items.map((m: any) => m.name).toSorted()).toEqual(names.toSorted())
      for (const m of items) await c.ok('media.remove', { id: m.id })
      await page.reload()
    }

    // All of it, or none: a part would look like all.
    up.fail['/Old%2520/'] = { status: 503, body: {}, times: 9 }
    await box.fill('https://cloud.example/s/Fo1derF0rSpring')
    await byLink.click()
    await see(page.locator('.toast'), 'The folder /Old%20/ in it cannot be read.')
    delete up.fail['/Old%2520/']
    await page.reload()
    await box.fill('https://photos.icloud.com/shared/album/0aFamily-only')
    await byLink.click()
    await see(page.locator('.toast'), 'Is “Anyone with the link” chosen in the sharing options')

    // In a post they stand in that order. More than one can take are for the library.
    await page.getByRole('button', { name: 'New post' }).first().click()
    await page.getByRole('textbox', { name: 'Post text' }).fill('A walk')
    await page.getByRole('button', { name: 'Library' }).click()
    const lib = page.locator('.lib')
    const find = lib.getByRole('searchbox', { name: 'Find files' })
    await find.fill('https://drive.google.com/drive/folders/many')
    await lib.getByRole('button', { name: 'Add the file at this link' }).click()
    await see(page.locator('.toast'), 'It holds 21 files, too many for a post.')
    await find.fill('https://drive.google.com/drive/folders/spring')
    await lib.getByRole('button', { name: 'Add the file at this link' }).click()
    await until(async () => (await page.locator('.mitem').count()) === 2)
    await see(page.locator('.mitem').first(), 'plain.png')
    await page.close()
    // An agent is given the link of each.
    const { token } = await c.ok('tokens.create', { name: 'Folders', scope: 'draft' })
    const agent = await mcpClient(s.base, token)('tools/call', {
      name: 'upload_media',
      arguments: { name: 'photo', url: 'https://drive.google.com/drive/folders/spring' },
    })
    expect(JSON.stringify(agent)).toContain(
      'That is a folder of 2 files. Add each by its own link: https://drive.google.com/file/d/shared4/view',
    )
    for (const m of (await c.ok('media.list')).items) await c.ok('media.remove', { id: m.id })
  })

  test('the link of a page, such as a product or an article, gives its picture', async () => {
    const c = await signIn(s, 'full', 'API')
    for (const [url, name] of [
      ['https://files.example/article', 'article'],
      // One that only says in another place which picture it has.
      ['https://files.example/oat-rye', 'oat-rye'],
      ['https://www.pexels.com/photo/white-ceramic-mug-302899/', 'white-ceramic-mug-302899'],
    ]) {
      const m = await c.ok('media.fromLink', { url })
      expect(m).toMatchObject({ kind: 'image', name })
      await c.ok('media.remove', { id: m.id })
    }
    // Not of a video, which is what the person wants there, nor of a page without one.
    for (const path of ['watch', 'described']) {
      const r = await c.call('media.fromLink', { url: `https://files.example/${path}` })
      expect(r.error.message).toContain('the page names no picture of its own.')
    }
  })

  test('a file from a link keeps its name, with every accent', async () => {
    const c = await signIn(s, 'full', 'API')
    for (const [id, name] of [
      ['shared2', 'Bánh mì 1.png'],
      ['shared3', 'Bánh mì 2.png'],
      ['shared4', 'plain.png'],
      ['shared5', "notes; filename*=UTF-8''photo.png"],
    ]) {
      const m = await c.ok('media.fromLink', { url: `https://drive.google.com/file/d/${id}/view` })
      expect(m.name).toBe(name)
      await c.ok('media.remove', { id: m.id })
    }
    // From Giphy: its page, or the picture on it, which is a WebP.
    for (const path of [
      'giphy.com/gifs/cat-computer-typing-JIX9t2j0ZTN9S',
      'giphy.com/gifs/JIX9t2j0ZTN9S',
      'i.giphy.com/JIX9t2j0ZTN9S.webp',
      'media4.giphy.com/media/v1.Y2lkPTc5MGI3NjEx-x_y/JIX9t2j0ZTN9S/giphy.webp',
    ]) {
      const m = await c.ok('media.fromLink', { url: `\u2068https://${path}\u2069` })
      expect(m.mime).toBe('image/gif')
      await c.ok('media.remove', { id: m.id })
    }
    // From Google Photos: a photo, a video, or one opened in an album.
    for (const [url, name] of [
      ['https://photos.app.goo.gl/Cake', 'cake.jpg'],
      ['https://photos.app.goo.gl/Party', 'party.mov'],
      ['https://photos.google.com/share/AF1QipAlbum_Album/photo/AF1Qip-Party?key=k', 'party.mov'],
    ]) {
      const m = await c.ok('media.fromLink', { url })
      expect([m.name, m.kind]).toEqual([name, name === 'cake.jpg' ? 'image' : 'video'])
      await c.ok('media.remove', { id: m.id })
    }
    const several = await c.call('media.fromLink', { url: 'https://photos.app.goo.gl/Album' })
    expect(several.error.message).toContain('It holds 2 files. Open the one you want there')
    const closed = await c.call('media.fromLink', { url: 'https://photos.app.goo.gl/Gone' })
    expect(closed.error.message).toContain('Is it shared with anyone who has the link?')
    // Shared from someone's Nextcloud.
    const cloud = await c.ok('media.fromLink', { url: 'https://cloud.example/s/QGeTH6WK8GKbPbW' })
    expect(cloud.name).toBe('Bánh mì.png')
    await c.ok('media.remove', { id: cloud.id })
    const page = await c.call('media.fromLink', { url: 'https://cloud.example/s/gone' })
    expect(page.error.message).toContain('It opens a page, not a file.')
    // OneDrive has no file for it, however it is shared.
    const drive = await c.call('media.fromLink', { url: 'https://1drv.ms/i/c/abc' })
    expect(drive.error.message).toContain('Download the file there, then add it here.')
    // From someone's Immich: one photo, or the one that is open in an album.
    for (const [path, name] of [
      ['share/KQo3Z3-one', 'Bún 1.png'],
      ['s/my-photo', 'Bún 1.png'],
      ['share/Agm8-album/photos/37608420-960a-4b42-9baf-7c9089910572', 'Bún 2.png'],
      // An iPhone photo (HEIC) comes as a JPEG.
      ['share/Agm8-album/photos/37608420-960a-4b42-9baf-7c9089910573', 'IMG_3_preview.jpeg'],
    ]) {
      const photo = await c.ok('media.fromLink', { url: `https://photos.example/${path}` })
      expect(photo.name).toBe(name)
      await c.ok('media.remove', { id: photo.id })
    }
    const album = await c.call('media.fromLink', { url: 'https://photos.example/share/Agm8-album' })
    expect(album.error.message).toContain('Open the one you want there, and use its address.')
    // The same for an address with accents that the link leads on to.
    const m = await c.ok('media.fromLink', { url: 'https://files.example/moved-accents' })
    await c.ok('media.remove', { id: m.id })
  })

  test('files no post uses can be deleted all at once, and one just put in a post stays', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    const [one, two, three, other] = [
      await uploadPng(c, 'spare-1.png'),
      await uploadPng(c, 'spare-2.png'),
      await uploadPng(c, 'spare-3.png'),
      await uploadPng(c, 'other.png'),
    ]
    const draft = (id: string) =>
      c.ok('posts.save', { channels: [], text: 'With a file', media: [{ id }], action: 'draft' })
    const used = await draft(one.id)
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Tidy')
    await page.goto(s.base + 'media')
    await page.getByRole('searchbox', { name: 'Find files' }).fill('spare')
    await until(async () => (await page.locator('.mtile').count()) === 3)
    // Offered only among the unused ones, and only for those shown.
    expect(await page.getByRole('button', { name: /^Delete all/ }).count()).toBe(0)
    await page.getByRole('button', { name: /^Unused/ }).click()
    const all = page.getByRole('button', { name: /^Delete all 2 \(\d+ B\)$/ })
    await see(all)
    await shot(page, '08e-media-unused')
    // Another device puts one in a post before the page hears of it.
    await page.route('**/api/rpc/media/list*', (r) => r.abort())
    const late = await draft(two.id)
    await all.click()
    await page.waitForTimeout(600)
    await page.getByRole('button', { name: 'Click again to delete 2 files' }).click()
    await see(page.locator('.toast'), 'Deleted 1 file')
    const left = (await c.ok('media.list')).items.map((m: any) => m.id)
    for (const m of [one, two, other]) expect(left).toContain(m.id)
    expect(left).not.toContain(three.id)
    expect((await c.fetch(three.path)).status).toBe(404)

    // Several at once are one line in Activity.
    const more = [await uploadPng(c, 'spare-4.png'), await uploadPng(c, 'spare-5.png')]
    expect(await c.ok('media.removeUnneeded', { ids: more.map((m) => m.id) })).toEqual({
      deleted: 2,
    })
    const log = await c.ok<any[]>('audit.list', { q: 'deleted' })
    expect(log.slice(0, 2).map((e) => e.summary)).toEqual([
      'Deleted 2 files no post needed',
      'Deleted the file spare-3.png',
    ])
    await page.close()
    for (const p of [used, late]) await c.ok('posts.remove', { id: p.id })
    await c.ok('media.removeUnneeded', { ids: [one.id, two.id, other.id] })
  })

  test('a file in Media shows the posts it is on, and the one it is needed for opens from there', async () => {
    const c = await signIn(s, 'full', 'API')
    await connectAll(c)
    await c.ok('settings.finishSetup')
    const pic = await uploadPng(c, 'shop-window.png')
    const save = (text: string, more: object) =>
      c.ok('posts.save', { channels: ['x'], text, media: [{ id: pic.id }], ...more })
    for (let i = 1; i <= 5; i++) await save(`Window idea ${i}`, { channels: [], action: 'draft' })
    await save('The shop window for spring', {
      action: 'schedule',
      scheduledAt: new Date(Date.now() + 3 * 864e5),
    })
    const page = track(await browser.newPage({ viewport: { width: 390, height: 844 } }))
    await login(page, 'full', 'Asks where a photo is')
    await page.goto(s.base + 'media')
    await page.locator('.mtile', { hasText: 'shop-window.png' }).click()
    const side = page.getByRole('complementary', { name: 'File details' })
    const on = side.getByRole('listitem')
    // The one still to come first.
    await see(on.first(), 'The shop window for spring')
    await see(on.first(), 'Scheduled')
    expect(await on.count()).toBe(3)
    await shot(page, 'media-used-in')
    await side.getByRole('button', { name: 'Show all' }).click()
    await see(on.nth(5), 'Window idea')
    // Taken off that post, the file is no longer on it.
    await on.first().getByRole('button').click()
    const post = page.getByRole('dialog')
    await see(post.getByLabel('Post text'))
    await post.getByRole('button', { name: 'Remove shop-window.png' }).click()
    await post.getByRole('button', { name: 'Save', exact: true }).click()
    await gone(post)
    await see(side.getByText('5 posts'))
    await gone(on.nth(5))
    await page.close()
  })

  test('files only on posts that went out long ago are found under Old, and deleted together to make room', async () => {
    const c = await signIn(s, 'full', 'API')
    const [old1, old2, reused, recent] = [
      await uploadPng(c, 'last-year-1.png'),
      await uploadPng(c, 'last-year-2.png'),
      await uploadPng(c, 'every-year.png'),
      await uploadPng(c, 'last-week.png'),
    ]
    const post = (...ids: string[]) =>
      c.ok('posts.save', {
        channels: [],
        text: 'It went out',
        media: ids.map((id) => ({ id })),
        action: 'draft',
      })
    const long = await post(old1.id, old2.id, reused.id)
    const week = await post(recent.id)
    const again = await post(reused.id)
    const page = track(await browser.newPage({ viewport: { width: 375, height: 700 } }))
    await login(page, 'full', 'Tidy phone')
    await page.goto(s.base + 'media')
    await see(page.getByRole('button', { name: /^Unused/ }))
    // Nothing is old yet, so there is no Old to choose.
    expect(await page.getByRole('button', { name: /^Old/ }).count()).toBe(0)
    const db = serverDb(s)
    for (const [id, days] of [
      [long.id, 100],
      [week.id, 7],
    ] as const)
      db.run("UPDATE posts SET status = 'published', published_at = ? WHERE id = ?", [
        Date.now() - days * 86400_000,
        id,
      ])
    db.close()
    await page.reload()
    await page.getByRole('button', { name: /^Old/ }).click()
    await see(page.getByText('Only on posts that went out over 3 months ago.'))
    expect((await page.locator('.mtile-name').allInnerTexts()).toSorted()).toEqual([
      'last-year-1.png',
      'last-year-2.png',
    ])
    await shot(page, '08f-media-old')
    await page.getByRole('button', { name: /^Delete all 2 / }).click()
    await page.waitForTimeout(600)
    await page.getByRole('button', { name: 'Click again to delete 2 files' }).click()
    await see(page.locator('.toast'), 'Deleted 2 files')
    // One a draft still uses stays, also when asked for by name; so does last week's.
    expect(await c.ok('media.removeUnneeded', { ids: [reused.id, recent.id] })).toEqual({
      deleted: 0,
    })
    const left = (await c.ok('media.list')).items.map((m: any) => m.id)
    expect(left).toContain(reused.id)
    expect(left).toContain(recent.id)
    expect((await c.ok('posts.get', { id: long.id })).status).toBe('published')
    await page.close()
    const back = serverDb(s)
    back.run("UPDATE posts SET status = 'draft' WHERE id IN (?, ?)", [long.id, week.id])
    back.close()
    for (const p of [long, week, again]) await c.ok('posts.remove', { id: p.id })
    await c.ok('media.removeUnneeded', { ids: [reused.id, recent.id] })
  })

  test('with hundreds of files, Media shows the newest 100 and more on request, and the composer the newest 60', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    const before = (await c.ok('media.list')).items.length
    const db = serverDb(s)
    const add = db.prepare(
      "insert into media (id, name, kind, mime, size, file_key, created_at) values (?, ?, 'image', 'image/png', 9, ?, ?)",
    )
    for (let i = before; i < 106; i++) add.run(`many${i}`, `many${i}.png`, `many${i}.png`, i)
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    await login(page, 'full', 'Many')
    await page.goto(s.base + 'media')
    const tiles = page.locator('.mtile')
    await see(page.locator('.qmore'), '100 of 106')
    // The last one listed deleted from the keyboard: focus goes to the file before it.
    const name = await tiles.nth(98).locator('.mtile-name').innerText()
    await tiles.nth(99).press('Enter')
    const del = page.getByRole('complementary').getByRole('button', { name: /delete/i })
    await del.press('Enter')
    await del.press('Enter')
    await see(page.locator('.qmore'), '100 of 105')
    expect(await page.evaluate(() => document.activeElement?.textContent)).toContain(name)
    expect(await tiles.count()).toBe(100)
    // From the keyboard: focus goes on to the first file it adds.
    await page.getByRole('button', { name: 'Show more' }).press('Enter')
    await gone(page.locator('.qmore'))
    expect(await tiles.count()).toBe(105)
    await until(() => tiles.nth(100).evaluate((el) => el === document.activeElement))
    await page.getByRole('button', { name: 'New post' }).first().click()
    await page.getByRole('button', { name: 'Library' }).click()
    await see(page.locator('.lib-note'), 'The newest 60 of 105 files')
    expect(await page.locator('.lib-item').count()).toBe(60)
    await shot(page, '08e-library-many')
    const find = page.locator('.lib').getByRole('searchbox')
    await find.fill('many104')
    await see(page.locator('.lib-item'), 'many104.png')
    await gone(page.locator('.lib-note'))
    await find.fill('no such file')
    await see(page.locator('.lib-note'), 'No other file has these words.')
    await page.close()
    db.run("delete from media where id like 'many%'")
  })

  test('alt text typed in Media is saved when you go Back', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    const m = await uploadPng(c, 'back.png', '')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Alt')
    await page.goto(s.base + 'calendar')
    await page.getByRole('link', { name: 'Media' }).click()
    await page.locator('.mtile', { hasText: 'back.png' }).click()
    await page.getByLabel('Alt text').fill('A blue square')
    await page.goBack()
    await until(
      async () =>
        (await c.ok('media.list')).items.find((x: any) => x.id === m.id).alt === 'A blue square',
    )
    await c.ok('media.remove', { id: m.id })
    await page.close()
  })

  test('a file uploaded while the Media page is still loading shows once it is up', async () => {
    await (await signIn(s, 'full', 'API')).ok('settings.finishSetup')
    const page = track(await browser.newPage())
    await login(page, 'full', 'Desk')
    // The list is read before the upload, and its answer comes in after it.
    const uploaded = page.waitForResponse((r) => r.url().includes('/api/media?name='))
    const read = Promise.withResolvers<void>()
    await page.route(
      '**/api/rpc/media/list*',
      async (r) => {
        const before = await r.fetch()
        read.resolve()
        await uploaded
        await Bun.sleep(500)
        await r.fulfill({ response: before }).catch(() => {})
      },
      { times: 1 },
    )
    await page.getByRole('link', { name: 'Media' }).click()
    await read.promise
    await page
      .locator('.med input[type=file]')
      .first()
      .setInputFiles({ name: 'early.png', mimeType: 'image/png', buffer: PNG })
    await see(page.locator('.med-name'), 'early.png')
    await page.close()
  })

  test('a recording as MKV or TS, a picture that moves as WebP and a voice memo go up as videos', async () => {
    const api = await signIn(s, 'full', 'API')
    await api.ok('settings.finishSetup')
    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    await login(page, 'full', 'Laptop')
    await page.getByRole('link', { name: 'Media' }).click()
    const file = page.locator('.med input[type=file]').first()
    for (const [from, seconds] of [
      ['film.mkv', 2],
      ['wave.webp', 3],
      // A voice memo: its sound wave is the picture.
      ['voice.m4a', 3],
    ] as const) {
      await file.setInputFiles(join(import.meta.dir, from))
      const name = from.replace(/\w+$/, 'mp4')
      await see(page.locator('.toast'), `Uploaded ${name}`)
      const film = (await api.ok('media.list')).items.find((m: any) => m.name === name)
      expect(film).toMatchObject({ mime: 'video/mp4', seconds: expect.closeTo(seconds, 0) })
      expect(film.cover).toBeTruthy()
      await api.ok('media.remove', { id: film.id })
    }
    const buffer = Buffer.from(await Bun.file(join(import.meta.dir, 'film.mpegts')).bytes())
    await file.setInputFiles({ name: 'game.ts', mimeType: '', buffer })
    await see(page.locator('.toast'), 'Uploaded game.mp4')
    // One it cannot read says what to do.
    await file.setInputFiles({ name: 'talk.mkv', mimeType: '', buffer: Buffer.from('no film') })
    await see(page.locator('.toast'), 'talk.mkv. Save it as MP4 first (in OBS: File › Remux')
    await file.setInputFiles({
      name: 'song.mp3',
      mimeType: 'audio/mpeg',
      buffer: Buffer.from('la'),
    })
    await see(
      page.locator('.toast'),
      'cannot turn song.mp3 into a video. Save it as M4A (AAC) first',
    )
    const voice = await Bun.file(join(import.meta.dir, 'voice.m4a')).bytes()
    await file.setInputFiles({
      name: 'half.m4a',
      mimeType: 'audio/mp4',
      buffer: Buffer.from(voice.slice(0, 3000)),
    })
    await see(page.locator('.toast'), 'half.m4a is damaged, or not all of it is there.')
    // The same from a link, such as an episode of a podcast.
    up.state.listed['/episode.m4a'] = voice
    await page
      .getByRole('searchbox', { name: 'Find files' })
      .fill('https://files.example/episode.m4a')
    await page.getByRole('button', { name: 'Add the file at this link' }).click()
    await see(page.locator('.toast'), 'Added episode.mp4')
    await shot(page, 'media-sound')
    // A voice message, as WhatsApp keeps it: this browser is asked to turn it into a video too.
    up.state.listed['/PTT-1.opus'] = new TextEncoder().encode('OggS and no sound')
    await page
      .getByRole('searchbox', { name: 'Find files' })
      .fill('https://files.example/PTT-1.opus')
    await page.getByRole('button', { name: 'Add the file at this link' }).click()
    await see(page.locator('.toast'), 'cannot turn PTT-1.opus into a video')
    // Its details are taller than this screen: the video still shows in full.
    const video = await page.locator('.med-prev').boundingBox()
    expect(video!.height).toBeCloseTo(video!.width * 0.75, 0)
    await page.close()
  })

  test('on a server at home without https, it says that making a video needs it', async () => {
    const c = await signIn(s, 'full', 'API')
    await connectAll(c)
    await c.ok('settings.finishSetup')
    const gif = await upload(c, Bun.file(join(import.meta.dir, 'wave.gif')), 'party.gif')
    const { id } = await c.ok('posts.save', {
      channels: ['facebook'],
      text: 'Party',
      media: [{ id: gif.id }],
      action: 'draft',
    })
    const page = track(await browser.newPage())
    await alsoAt(page, 'http://nas.local:8080/')
    await login(page, 'full', 'Kitchen', 'http://nas.local:8080/')
    await page.goto('http://nas.local:8080/media')
    await page
      .locator('.med input[type=file]')
      .first()
      .setInputFiles(join(import.meta.dir, 'voice.m4a'))
    await see(page.locator('.toast'), 'voice.m4a into a video only with Wingpost open over https.')
    await page.goto(`http://nas.local:8080/?post=${id}`)
    await see(
      page.locator('.cm'),
      'With Wingpost open over https, your browser can make a video of party.gif for Facebook.',
    )
    await shot(page, 'no-https')
    await page.close()
  })

  test('a file uploaded on the Media page gets alt text, and can be deleted; an iPhone photo goes as a JPEG', async () => {
    const api = await signIn(s, 'full', 'API')
    await api.ok('settings.finishSetup')
    const page = track(await browser.newPage({ viewport: { width: 1440, height: 900 } }))
    await login(page, 'full', 'Laptop')
    await page.getByRole('link', { name: 'Media' }).click()
    // The picker offers only the types Wingpost takes. (An iPhone is not told of HEIC: it sends JPEG then.)
    expect(await page.locator('.med input[type=file]').first().getAttribute('accept')).toBe(
      'image/jpeg,image/png,image/gif,image/webp,image/avif,image/svg+xml,image/heic,.heic,video/mp4,video/quicktime,video/webm,.mkv,.ts,.mp3,.m4a,.wav,.ogg,.opus,.aac,.flac,application/pdf',
    )
    await page
      .locator('.med input[type=file]')
      .first()
      .setInputFiles({ name: 'sunrise.png', mimeType: 'image/png', buffer: PNG })
    await see(page.locator('.toast'), 'Uploaded sunrise.png')
    const tile = page.locator('.mtile', { hasText: 'sunrise.png' })
    await see(tile, 'No alt text')
    // The new file opens on the side, where its alt text is saved on leaving the box.
    const side = page.getByRole('complementary', { name: 'File details' })
    await see(side.locator('.med-name'), 'sunrise.png')
    await side.getByLabel('Alt text').fill('The sun over the sea')
    await side.getByLabel('Alt text').blur()
    await see(page.locator('.toast'), 'Alt text saved')
    await gone(tile.locator('.mtile-warn'))
    const { items } = await api.ok('media.list')
    expect(items.find((m: any) => m.name === 'sunrise.png').alt).toBe('The sun over the sea')

    // Deleting asks once: the first click only arms the button.
    await side.getByRole('button', { name: 'Delete' }).click()
    expect(await tile.count()).toBe(1)
    await side.getByRole('button', { name: 'Click again to delete' }).click({ delay: 500 })
    await see(page.locator('.toast'), 'Deleted sunrise.png')
    await gone(tile)

    // An iPhone photo (HEIC) goes as a JPEG where the browser can read it (Safari; here a photo
    // Chromium can read stands in), and elsewhere with a part of Wingpost that is loaded for it.
    const file = page.locator('.med input[type=file]').first()
    await file.setInputFiles({ name: 'IMG_7.HEIC', mimeType: 'image/heic', buffer: PNG })
    await see(page.locator('.toast'), 'Uploaded IMG_7.jpg')
    await file.setInputFiles(join(import.meta.dir, 'iphone-photo.heic'))
    await see(page.locator('.toast'), 'Uploaded iphone-photo.jpg')
    const photo = (await api.ok('media.list')).items.find((m: any) => m.name === 'iphone-photo.jpg')
    expect(photo).toMatchObject({ mime: 'image/jpeg', width: 96, height: 64 })
    // Red on the left and blue on the right, as strong as on the iPhone: its 230 is more here.
    const [left, right] = await page.evaluate(async (path) => {
      const img = await createImageBitmap(await (await fetch(path)).blob())
      const draw = new OffscreenCanvas(img.width, img.height).getContext('2d')!
      draw.drawImage(img, 0, 0)
      return [10, 80].map((x) => [...draw.getImageData(x, 30, 1, 1).data])
    }, photo.path)
    expect(left[0]).toBeGreaterThan(240)
    expect(left[2]).toBeLessThan(80)
    expect(right[2]).toBeGreaterThan(170)
    expect(right[0]).toBeLessThan(80)
    // One that is damaged is not kept.
    const heic = Buffer.from('\0\0\0\x18ftypheic\0\0\0\0mif1heic')
    await file.setInputFiles({ name: 'IMG_8.HEIC', mimeType: 'image/heic', buffer: heic })
    await see(page.locator('.toast'), 'IMG_8.HEIC is an iPhone photo (HEIC).')
    const after = (await api.ok('media.list')).items.map((m: any) => m.name)
    expect(after).toContain('IMG_7.jpg')
    expect(after).not.toContain('IMG_8.HEIC')
    // So does an AVIF, as many web pages use; its see-through half turns white, not black.
    await file.setInputFiles({ name: 'logo.avif', mimeType: 'image/avif', buffer: AVIF })
    await see(page.locator('.toast'), 'Uploaded logo.jpg')
    const logo = (await api.ok('media.list')).items.find((m: any) => m.name === 'logo.jpg')
    const corner = await page.evaluate(async (path) => {
      const img = await createImageBitmap(await (await fetch(path)).blob())
      const draw = new OffscreenCanvas(img.width, img.height).getContext('2d')!
      draw.drawImage(img, 0, 0)
      return [img.width, img.height, Math.min(...draw.getImageData(1, 1, 1, 1).data)]
    }, logo.path)
    expect(corner.slice(0, 2)).toEqual([16, 12])
    expect(corner[2]).toBeGreaterThan(240)
    // A photo made for print has four inks: it gets the colours of a screen.
    await file.setInputFiles({ name: 'flyer.jpg', mimeType: 'image/jpeg', buffer: FOR_PRINT })
    await see(page.locator('.toast'), 'Uploaded flyer.jpg')
    const flyer = (await api.ok('media.list')).items.find((m: any) => m.name === 'flyer.jpg')
    expect(flyer).toMatchObject({ width: 64, height: 48, mime: 'image/jpeg' })
    const bytes = Buffer.from(
      await page.evaluate(
        async (path) => [...new Uint8Array(await (await fetch(path)).arrayBuffer())],
        flyer.path,
      ),
    )
    // "Start of frame", its length, 8 bits, the height and width, then the number of colours.
    const at = bytes.indexOf(Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, 0, 48, 0, 64]))
    expect(bytes[at + 9]).toBe(3)
    // A drawing, such as a logo, is a PNG: large, though it says it is an icon, and still see-through.
    const drawing =
      '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="12"><circle cx="12" cy="6" r="5" fill="#c2410c"/></svg>'
    await file.setInputFiles({
      name: 'mark.svg',
      mimeType: 'image/svg+xml',
      buffer: Buffer.from(drawing),
    })
    await see(page.locator('.toast'), 'Uploaded mark.png')
    const mark = (await api.ok('media.list')).items.find((m: any) => m.name === 'mark.png')
    expect(mark).toMatchObject({ width: 2000, height: 1000, seeThrough: true })
    // Its circle is there, and around it nothing.
    const [middle, edge] = await page.evaluate(async (path) => {
      const img = await createImageBitmap(await (await fetch(path)).blob())
      const draw = new OffscreenCanvas(img.width, img.height).getContext('2d')!
      draw.drawImage(img, 0, 0)
      return [1000, 10].map((x) => [...draw.getImageData(x, 500, 1, 1).data])
    }, mark.path)
    expect(middle).toEqual([0xc2, 0x41, 0x0c, 255])
    expect(edge[3]).toBe(0)
    // A file picked while another still goes up goes up too.
    await file.setInputFiles({ name: 'one.png', mimeType: 'image/png', buffer: PNG })
    await file.setInputFiles({ name: 'two.png', mimeType: 'image/png', buffer: PNG })
    await until(async () => {
      const names = (await api.ok('media.list')).items.map((m: any) => m.name)
      return names.includes('one.png') && names.includes('two.png')
    })
    await gone(page.getByRole('button', { name: 'Uploading…' }))
    // A video shows how long it is.
    const clip = { name: 'walk.mp4', mimeType: 'video/mp4', buffer: Buffer.from(mp4(75)) }
    await file.setInputFiles(clip)
    await see(side.locator('.med-name'), 'walk.mp4')
    await see(side.locator('dd', { hasText: '1:15' }))
    // One the browser can play gets a picture in the library; this one keeps the icon.
    const tileOf = (name: string) => page.locator('.mtile', { hasText: name })
    await see(tileOf('walk.mp4').locator('svg'))
    await gone(tileOf('walk.mp4').locator('img'))
    const film = await page.evaluate(async () => {
      const c = document.createElement('canvas')
      c.width = 320
      c.height = 180
      const g = c.getContext('2d')!
      const rec = new MediaRecorder(c.captureStream(20), { mimeType: 'video/webm' })
      const parts: Blob[] = []
      rec.ondataavailable = (e) => parts.push(e.data)
      const over = new Promise((ok) => (rec.onstop = ok))
      rec.start()
      const start = Date.now()
      for (let i = 0; i < 30; i++) {
        // By the clock: a slow computer draws fewer in a second.
        g.fillStyle = Date.now() - start < 250 ? '#000' : '#0a0'
        g.fillRect(0, 0, 320, 180)
        await new Promise((ok) => setTimeout(ok, 50))
      }
      rec.stop()
      await over
      return [...new Uint8Array(await new Blob(parts).arrayBuffer())]
    })
    await file.setInputFiles({
      name: 'green.webm',
      mimeType: 'video/webm',
      buffer: Buffer.from(film),
    })
    await see(side.locator('.med-name'), 'green.webm')
    const pic = tileOf('green.webm').locator('img')
    await see(pic)
    // Not its black start.
    const [r, green] = await pic.evaluate(async (img: HTMLImageElement) => {
      await img.decode()
      const c = document.createElement('canvas')
      const g = c.getContext('2d')!
      g.drawImage(img, 0, 0)
      return g.getImageData(20, 20, 1, 1).data
    })
    expect(r).toBeLessThan(60)
    expect(green).toBeGreaterThan(120)
    if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT })
    await page.close()
  })

  test('the cover of a video is picked in Media or in the Instagram preview, and the reel goes out with it', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectInstagram(c)
    await connectAll(c)
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Studio')
    await page.goto(s.base + 'media')
    await page
      .locator('input[type=file]')
      .setInputFiles({ name: 'oven.mp4', mimeType: 'video/mp4', buffer: FILM })
    const side = page.locator('.med-side')
    await see(side.locator('.med-name'), 'oven.mp4')
    const pic = page.locator('.mtile', { hasText: 'oven.mp4' }).locator('img')
    await see(pic)
    const greenOf = () =>
      pic.evaluate(async (img: HTMLImageElement) => {
        await img.decode()
        const g = document.createElement('canvas').getContext('2d')!
        g.drawImage(img, 0, 0)
        const [r, green] = g.getImageData(5, 5, 1, 1).data
        return green > r
      })
    // One second in at first.
    expect(await greenOf()).toBe(false)
    const cover = side.getByRole('slider', { name: 'Cover' })
    expect(await cover.inputValue()).toBe('1')
    await cover.fill('3')
    await see(page.locator('.toast'), 'Cover saved')
    await until(greenOf)
    await shot(page, '09c-cover')
    const film = (await c.ok('media.list')).items.find((m: any) => m.name === 'oven.mp4')
    expect(film.cover).toBe(3)
    const [log] = await c.ok<any[]>('audit.list', { action: 'media.cover' })
    expect(log.summary).toBe('Changed the cover of oven.mp4')
    // In the composer, under Instagram's preview.
    const p = await c.ok('posts.save', {
      channels: ['instagram', 'facebook', 'bluesky'],
      text: 'Fresh',
      media: [{ id: film.id }],
      action: 'draft',
    })
    await page.goto(`${s.base}?post=${p.id}`)
    const dialog = page.getByRole('dialog')
    const inPost = dialog.getByRole('slider', { name: 'Cover' })
    const preview = (on: string) => dialog.getByRole('button', { name: `Preview on ${on}` }).click()
    await preview('Instagram')
    expect(await inPost.inputValue()).toBe('3')
    await inPost.fill('2.5')
    await until(async () => (await c.ok('posts.get', { id: p.id })).media[0].cover === 2.5)
    await shot(page, '09d-cover-in-post')
    // Also under Facebook's preview, but not under Bluesky's, which picks its own.
    await preview('Bluesky')
    await until(async () => (await inPost.count()) === 0)
    await preview('Facebook')
    await see(inPost)
    // With every preview shown, they tell the same.
    await dialog.getByRole('button', { name: 'All previews' }).click()
    await until(async () => (await inPost.count()) === 2)
    await inPost.first().fill('1.5')
    await until(async () => (await inPost.last().inputValue()) === '1.5')
    // It is the file's, not a change to the post still to save.
    await page.keyboard.press('Escape')
    await gone(dialog)
    await page.goto(`${s.base}?post=${p.id}`)
    await preview('Instagram')
    await see(inPost)
    expect(await page.locator('.toast', { hasText: 'Restored' }).count()).toBe(0)
    await page.close()
    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    try {
      await c.ok('posts.save', { ...p, media: [{ id: film.id }], action: 'now' })
      await waitForPost(c, p.id, 'published')
      const sent = up.state.igContainers[up.state.igPosts[0].container]
      expect(sent).toMatchObject({ media_type: 'REELS', thumb_offset: '1500' })
    } finally {
      await c.ok('settings.savePublicUrl', { url: s.base })
    }
    // A moment that is not in it.
    const late = await sendStill(c, film.id, photo(90, 160), 9)
    expect(await late.json()).toEqual({ error: 'Pick a moment in the video.' })
  })

  test('a photo of your own can be the cover of a video, and the reel goes out with it', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectInstagram(c)
    const film = await upload(c, FILM, 'dough.mp4')
    const p = await c.ok('posts.save', {
      channels: ['instagram'],
      text: 'Risen',
      media: [{ id: film.id }],
      action: 'draft',
    })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'write', 'Studio')
    await page.goto(`${s.base}?post=${p.id}`)
    const cover = page.getByRole('dialog').locator('.cover')
    // An agent's video has no picture yet.
    const tile = page.getByRole('dialog').locator('img.thumb')
    await see(cover)
    expect(await tile.count()).toBe(0)
    const pick = async (name: string, buffer: Uint8Array) => {
      const [chooser] = await Promise.all([
        page.waitForEvent('filechooser'),
        cover.getByRole('button', { name: 'photo' }).click(),
      ])
      await chooser.setFiles({ name, mimeType: 'image/png', buffer: Buffer.from(buffer) })
    }
    await pick('torn.png', new Uint8Array(20))
    await see(page.locator('.toast'), 'This photo cannot be read. Pick a JPEG or PNG.')
    await pick('poster.png', photo(1440, 2560))
    await see(cover.getByRole('button', { name: 'Use another photo' }))
    await shot(page, '09e-own-cover')
    await see(tile)
    // The preview shows it, not the video.
    const poster = page.getByRole('dialog').locator('.pv video')
    await until(async () => (await poster.getAttribute('poster'))!.includes('&v='))
    const small = await page.evaluate(
      async (src) => {
        const img = await createImageBitmap(await (await fetch(src)).blob())
        return [img.width, img.height]
      },
      (await poster.getAttribute('poster'))!,
    )
    expect(small).toEqual([1080, 1920])
    await page.close()
    expect((await c.ok('posts.get', { id: p.id })).media[0]).toMatchObject({ cover: null })

    await c.ok('settings.savePublicUrl', { url: 'https://post.example.com' })
    const sent = async () => {
      const made = await c.ok('posts.save', {
        channels: ['instagram'],
        text: 'Risen',
        media: [{ id: film.id }],
        action: 'now',
      })
      await waitForPost(c, made.id, 'published')
      return up.state.igContainers[up.state.igPosts[0].container]
    }
    try {
      const { cover_url, thumb_offset } = await sent()
      expect(thumb_offset).toBeUndefined()
      // Instagram fetches it with no sign-in.
      const got = await fetch(cover_url.replace('https://post.example.com/', s.base))
      expect(got.headers.get('content-type')).toBe('image/jpeg')
      expect(await new Bun.Image(await got.bytes()).metadata()).toMatchObject({
        format: 'jpeg',
        width: 1080,
        height: 1920,
      })
      // A moment of the video again.
      expect((await sendStill(c, film.id, photo(90, 160), 2)).status).toBe(200)
      const again = await sent()
      expect([again.cover_url, again.thumb_offset]).toEqual([undefined, '2000'])
    } finally {
      await c.ok('settings.savePublicUrl', { url: s.base })
    }
  })

  test('through Zernio a reel goes out with the cover picked for it too', async () => {
    const c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    up.state.zAccounts.push({ ...up.state.zAccounts[0], id: 'zig', platform: 'instagram' })
    await connectZernio(c, 'zernio-instagram')
    const film = await upload(c, FILM, 'crust.mp4')
    const sent = async () => {
      const p = await c.ok('posts.save', {
        channels: ['zernio-instagram'],
        text: 'Crisp',
        media: [{ id: film.id }],
        action: 'now',
      })
      await waitForPost(c, p.id, 'published')
      return up.state.zPosts.at(-1).platforms[0].platformOptions
    }
    await sendStill(c, film.id, photo(90, 160), 2)
    expect(await sent()).toEqual({ thumbOffset: 2000 })
    const own = await sendStill(c, film.id, photo(720, 1280, false, true), null)
    expect(own.status).toBe(200)
    expect(await sent()).toEqual({ thumbnailUrl: expect.stringContaining('zernio') })
    expect(up.state.zUploads.at(-1)).toMatchObject({ name: 'cover.jpg', type: 'image/jpeg' })
    await c.ok('channels.remove', { id: 'zernio-instagram' })
  })

  test('no errors in the browser console', () => {
    expect(errors).toEqual([])
  })
})

describe('a file opened in a tab of its own', () => {
  /** A real WebM video: 32 x 24 pixels, red, 0.4 seconds. */
  const WEBM = Buffer.from(
    'GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAIUEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHYTbuMU6uEElTDZ1OsggEeTbuMU6uEHFO7a1OsggH+7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsirXsYMPQkBNgI1MYXZmNjAuMTYuMTAwV0GNTGF2ZjYwLjE2LjEwMESJiEB5AAAAAAAAFlSua8GuAQAAAAAAADjXgQFzxYgIvorIioVTdJyBACK1nIN1bmSIgQCGhVZfVlA4g4EBI+ODhAvrwgDgibCBILqBGJqBAhJUw2f8c3OgY8CAZ8iaRaOHRU5DT0RFUkSHjUxhdmY2MC4xNi4xMDBzc9ZjwItjxYgIvorIioVTdGfIoUWjh0VOQ09ERVJEh5RMYXZjNjAuMzEuMTAyIGxpYnZweGfIoUWjiERVUkFUSU9ORIeTMDA6MDA6MDAuNDAwMDAwMDAwAB9DtnXa54EAo76BAACAEAMAnQEqIAAYAABHCIWFiIWEiAICAnWqA/gD+gIIWQy9AP79bvP/45k3MMT/jm3/8WE8DijI//FRAKOVgQDIALEBAAEQEAAYABhYL/QACHAAHFO7a5G7j7OBALeK94EB8YIBn/CBAw==',
    'base64',
  )

  test('a video from the library plays, with nothing blocked', async () => {
    const c = await signIn(s, 'full', 'API')
    const v = await upload(c, WEBM, 'clip.webm')
    const ctx = await browser.newContext()
    const [name, value] = c.cookie.split('=')
    await ctx.addCookies([{ name, value, url: s.base }])
    const page = await ctx.newPage()
    const blocked: string[] = []
    page.on('console', (m) => {
      if (m.text().includes('Content Security Policy')) blocked.push(m.text())
    })
    // As "Open video in new tab", or a pasted "Copy video address".
    await page.goto(s.base + v.path)
    await page.waitForFunction(() => document.querySelector('video')?.videoWidth, null, {
      timeout: T,
    })
    expect(blocked).toEqual([])
    await ctx.close()
  })
})

// Media library: what a person sees on the Media page.
describe('the Media page, from the keyboard and when it cannot load', () => {
  let s: Server, browser: Browser
  const up = startUpstream()

  async function login(page: Page, name: string) {
    await page.goto(s.base)
    await page.getByRole('button', { name: 'Full', exact: true }).click()
    await page.locator('#code-in').fill(await s.code('full', name))
    await page.getByRole('button', { name: 'Unlock workspace' }).click()
    await page.locator('#code-in').waitFor({ state: 'hidden', timeout: T })
  }

  /** What has the keyboard focus: a button's text, or BODY when focus fell to the top of the page. */
  const focused = (page: Page) =>
    page.evaluate(() =>
      document.activeElement === document.body || !document.activeElement
        ? 'BODY'
        : (document.activeElement.textContent ?? '').trim(),
    )

  beforeAll(async () => {
    s = await startServer({ upstream: up.url })
    await (await signIn(s, 'full', 'API')).ok('settings.finishSetup')
    browser = await launch()
  })
  afterAll(async () => {
    await browser?.close()
    await s.stop()
    void up.stop()
  })

  describe('the Media page', () => {
    test('alt text written in Media goes into a new post that already had the file', async () => {
      const c = await signIn(s, 'full', 'API')
      await uploadPng(c, 'kept.png', '')
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
      try {
        await login(page, 'Alt writer')
        // A new post with the file, left unsent.
        await page.getByRole('button', { name: 'New post', exact: true }).click()
        await page.locator('#cm-text').fill('Half an idea')
        await page.getByRole('button', { name: 'Library' }).click()
        await page.locator('.lib-item', { hasText: 'kept.png' }).click()
        await see(page.getByLabel('Alt text for kept.png'))
        await page.keyboard.press('Escape')
        await gone(page.getByRole('dialog'))
        // The alt text is written in Media, then the file is used in a new post.
        await page.goto(s.base + 'media')
        await page.locator('.mtile', { hasText: 'kept.png' }).click()
        await page.getByRole('textbox', { name: /^Alt text/ }).fill('A green leaf')
        await page.getByRole('button', { name: 'Use in new post' }).click()
        const alt = page.getByRole('dialog').getByLabel('Alt text for kept.png')
        await see(alt)
        expect(await alt.inputValue()).toBe('A green leaf')
      } finally {
        await page.close()
      }
    })

    test('with a keyboard, uploading a file keeps focus on the Upload button', async () => {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
      try {
        await login(page, 'Keyboard uploader')
        await page.goto(s.base + 'media')
        // Loaded, so nothing takes the focus after it is put on Upload.
        await see(page.getByText(/ used$/))
        const button = page.getByRole('button', { name: 'Upload' })
        // The upload takes a moment, as on a real connection.
        await page.route('**/api/media?*', async (r) => {
          await new Promise((ok) => setTimeout(ok, 500))
          await r.continue()
        })
        await button.focus()
        // The file picked in the window Upload opens.
        await page
          .locator('.med-tool input[type=file]')
          .setInputFiles({ name: 'keys.png', mimeType: 'image/png', buffer: PNG })
        await see(page.locator('.toast'), 'Uploaded keys.png')
        await until(async () => (await focused(page)) === 'Upload')
      } finally {
        await page.close()
      }
    })

    test('with a keyboard, deleting a file leaves focus in the library, not at the top of the page', async () => {
      const c = await signIn(s, 'full', 'API')
      await upload(c, PNG, 'gone-soon.png', 'A dot')
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
      try {
        await login(page, 'Keyboard deleter')
        await page.goto(s.base + 'media')
        await page.locator('.mtile', { hasText: 'gone-soon.png' }).focus()
        await page.keyboard.press('Enter')
        const side = page.getByRole('complementary', { name: 'File details' })
        await see(side.locator('.med-name'), 'gone-soon.png')
        await side.getByRole('button', { name: 'Delete' }).focus()
        // On a slow line the file can go well before the rest of the page is up to date.
        await page.route('**/api/rpc/state', () => {})
        await page.keyboard.press('Enter')
        await page.keyboard.press('Enter')
        await see(page.locator('.toast'), 'Deleted gone-soon.png')
        await side.waitFor({ state: 'hidden', timeout: T })
        expect(await focused(page)).not.toBe('BODY')
      } finally {
        await page.close()
      }
    })

    test('a file opened while another uploads or is being deleted stays open', async () => {
      const c = await signIn(s, 'full', 'API')
      await upload(c, PNG, 'reading.png', '')
      await upload(c, PNG, 'leaving.png', '')
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
      try {
        await login(page, 'Fast clicker')
        await page.goto(s.base + 'media')
        const tile = (name: string) => page.locator('.mtile', { hasText: name })
        const name = page.locator('.med-name')
        const slow = async (r: Route) => {
          await Bun.sleep(700)
          await r.continue()
        }
        await page.route('**/api/media?*', slow)
        await page.route('**/api/rpc/media/remove', slow)
        await see(tile('leaving.png'))
        await page
          .locator('.med-tool input[type=file]')
          .setInputFiles({ name: 'arriving.png', mimeType: 'image/png', buffer: PNG })
        await tile('leaving.png').click()
        await see(tile('arriving.png'))
        await see(name, 'leaving.png')
        const del = page.getByRole('complementary').getByRole('button', { name: 'Delete' })
        await del.click()
        await page
          .getByRole('complementary')
          .getByRole('button', { name: /again/i })
          .click({ delay: 500 })
        await tile('reading.png').click()
        await gone(tile('leaving.png'))
        await see(name, 'reading.png')
      } finally {
        await page.close()
      }
    })

    test('a file added while another uploads is uploaded too', async () => {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
      try {
        await login(page, 'Two at once')
        await page.goto(s.base + 'media')
        await see(page.getByText(/ used$/))
        await page.route('**/api/media?*', async (r) => {
          await new Promise((ok) => setTimeout(ok, 800))
          await r.continue()
        })
        const input = page.locator('.med-tool input[type=file]')
        await input.setInputFiles({ name: 'first.png', mimeType: 'image/png', buffer: PNG })
        await see(page.getByRole('button', { name: 'Uploading…' }))
        await input.setInputFiles({ name: 'second.png', mimeType: 'image/png', buffer: PNG })
        await see(page.locator('.mtile', { hasText: 'first.png' }))
        await see(page.locator('.mtile', { hasText: 'second.png' }))
        await see(page.getByRole('button', { name: 'Upload', exact: true }))
      } finally {
        await page.close()
      }
    })

    test('the screen stays on while a file goes up, also after you come back to the page, and may go off after', async () => {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
      try {
        // The locks held now. As a phone does, it lets go of them when one leaves the page.
        await page.addInitScript(() => {
          const held = new Set<object>()
          const request = async () => {
            const lock = { release: async () => void held.delete(lock) }
            held.add(lock)
            return lock
          }
          Object.assign(window, { held })
          Object.defineProperty(navigator, 'wakeLock', { value: { request } })
        })
        const held = () => page.evaluate(() => (window as any).held.size as number)
        await login(page, 'Stays awake')
        await page.goto(s.base + 'media')
        await see(page.getByText(/ used$/))
        const go = Promise.withResolvers<void>()
        await page.route('**/api/media?*', async (r) => (await go.promise, r.continue()))
        expect(await held()).toBe(0)
        await page
          .locator('.med-tool input[type=file]')
          .setInputFiles({ name: 'long.png', mimeType: 'image/png', buffer: PNG })
        await until(async () => (await held()) === 1)
        await page.evaluate(() => {
          ;(window as any).held.clear()
          document.dispatchEvent(new Event('visibilitychange'))
        })
        expect(await held()).toBe(1)
        go.resolve()
        await see(page.locator('.mtile', { hasText: 'long.png' }))
        await until(async () => (await held()) === 0)
        await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
        expect(await held()).toBe(0)
      } finally {
        await page.close()
      }
    })

    test('a file too large for the proxy in front of Wingpost says what to change', async () => {
      const page = await browser.newPage()
      try {
        await login(page, 'Behind nginx')
        await page.goto(s.base + 'media')
        await page.route('**/api/media?*', (r) =>
          r.fulfill({ status: 413, contentType: 'text/html', body: '<h1>413</h1>' }),
        )
        await page
          .locator('.med-tool input[type=file]')
          .setInputFiles({ name: 'big.png', mimeType: 'image/png', buffer: PNG })
        await see(
          page.locator('.toast'),
          /The proxy in front of Wingpost refuses \d+ B at once. Raise its upload limit to 50\.0 MB/,
        )
      } finally {
        await page.close()
      }
    })

    test('a large video goes up in pieces, past a Cloudflare tunnel even when one is lost', async () => {
      const file = join(tmp('large'), 'holiday.mp4')
      await Bun.write(file, mp4(5, undefined, 120 * 1024 * 1024))
      const pieces: number[] = []
      const tunnel = proxyTo(s.base, (path, bytes) => {
        if (path !== '/api/media') return
        // Cloudflare takes 100 MB at once.
        if (bytes > 100_000_000) return new Response('Too large', { status: 413 })
        // One is lost on the way.
        if (pieces.push(bytes) === 2) return new Response('Bad gateway', { status: 502 })
        // And so is the answer to the last step.
        if (pieces.length === 5) return 'lost'
      })
      const page = await browser.newPage()
      try {
        await login(page, 'Tunnel')
        await page.goto(tunnel.base + 'media')
        await page.locator('.med-tool input[type=file]').setInputFiles(file)
        await see(page.locator('.mtile', { hasText: 'holiday.mp4' }))
        expect(pieces).toEqual([50_000_000, 50_000_000, 50_000_000, 25_829_120, 0, 0])
        expect(await page.locator('.mtile', { hasText: 'holiday.mp4' }).count()).toBe(1)
        const c = await signIn(s, 'full', 'API')
        const got = (await c.ok('media.list')).items.find((m: any) => m.name === 'holiday.mp4')
        const hash = (b: ArrayBuffer) => Bun.SHA256.hash(b, 'hex')
        expect(hash(await (await c.fetch(got.path)).arrayBuffer())).toBe(
          hash(await Bun.file(file).arrayBuffer()),
        )
      } finally {
        await page.close()
        void tunnel.stop()
        rmSync(file)
      }
    })

    test('Cancel stops a large upload at once, also while it waits to try again', async () => {
      const file = join(tmp('large'), 'cancelled.mp4')
      await Bun.write(file, mp4(5, undefined, 60_000_000))
      const page = await browser.newPage()
      try {
        await login(page, 'Tunnel down')
        await page.goto(s.base + 'media')
        let tries = 0
        await page.route('**/api/media?*', (r) => {
          tries++
          return r.fulfill({ status: 530, contentType: 'text/html', body: '<h1>530</h1>' })
        })
        await page.locator('.med-tool input[type=file]').setInputFiles(file)
        // The third try comes 4 seconds after the second.
        await until(async () => tries >= 2, 40_000)
        await page.getByRole('button', { name: 'Cancel' }).click()
        await page.getByRole('button', { name: 'Upload', exact: true }).waitFor({ timeout: 2500 })
      } finally {
        await page.close()
        rmSync(file)
      }
    })

    test('Media says how much room the server has left once that is little', async () => {
      const page = await browser.newPage({
        viewport: { width: 375, height: 700 },
      })
      try {
        await login(page, 'Small server')
        let free = 40e9
        await page.route('**/api/rpc/media/list*', async (r) => {
          const res = await r.fetch()
          const body = await res.json()
          body.json.free = free
          await r.fulfill({ response: res, json: body })
        })
        await page.goto(s.base + 'media')
        await see(page.getByText(/^[\d.]+ \w+ used$/))
        free = 1.2e9
        await page.reload()
        await see(page.getByText(/^1\.2 GB free, [\d.]+ \w+ used$/))
        await shot(page, 'media-little-room')
      } finally {
        await page.close()
      }
    })

    test('a library that cannot load says so, rather than showing no files and 0 B used', async () => {
      const c = await signIn(s, 'full', 'API')
      await uploadPng(c, 'there.png')
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
      try {
        await login(page, 'Patchy')
        await page.route('**/api/rpc/media/list*', (r) => r.abort('internetdisconnected'))
        await page.goto(s.base + 'media')
        await see(page.locator('.med-tool'))
        // Asked three times (two retries), then given up.
        await page.waitForTimeout(5000)
        const text = await page.locator('.med').innerText()
        expect(text).not.toContain('0 B used')
        expect(text).toContain('Could not load the files. Try again in a moment.')
      } finally {
        await page.close()
      }
    })
  })
})
