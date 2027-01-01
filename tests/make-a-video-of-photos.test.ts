// The photos of a post become a video, for where only a video goes, or a Reel does better.
import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { browser, errors, gone, login, openBrowser, s, see, shot, track } from './browser'
import { type Client, connectAll, connectYouTube, photo, signIn, upload } from './harness'

openBrowser()

let c: Client
let photos: { id: string }[]
beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await connectYouTube(c)
  await c.ok('settings.finishSetup')
  photos = [
    await upload(c, photo(600, 400), 'dough.jpg', 'Dough in a bowl'),
    await upload(c, photo(400, 600), 'oven.jpg', 'A hot oven'),
  ]
})
async function draft(channels: string[]) {
  const { id } = await c.ok('posts.save', {
    channels,
    text: 'How we bake',
    media: photos.map(({ id }) => ({ id })),
    action: 'draft',
  })
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
  await login(page, 'write', 'Baker')
  await page.goto(`${s.base}?post=${id}`)
  return { id, page, dialog: page.getByRole('dialog', { name: 'Video of the photos' }) }
}
const mediaOf = async (id: string) => (await c.ok('posts.get', { id })).media
const inLibrary = async (id: string) =>
  (await c.ok('media.list')).items.find((m: any) => m.id === id)

test('for YouTube, which takes no photos, while the others keep them', async () => {
  const { id, page, dialog } = await draft(['x', 'youtube'])
  await page.getByRole('button', { name: 'Make a video of the photos for YouTube' }).click()
  await see(dialog.getByText('1 of 2'))
  await shot(page, 'photo-video')
  await dialog.getByRole('button', { name: 'Next picture' }).click()
  await see(dialog.getByRole('img', { name: 'oven.jpg' }))
  await dialog.getByRole('button', { name: 'Wide 16:9' }).click()
  await dialog.getByRole('button', { name: '2 s', exact: true }).click()
  await shot(page, 'photo-video-wide')
  await dialog.getByRole('button', { name: 'Make a video of 4 seconds' }).click()
  await gone(dialog)
  await see(page.getByText('Only on YouTube', { exact: true }))
  await gone(page.getByText(/^YouTube (needs|takes)/))
  await page.getByRole('button', { name: 'Save draft' }).click()
  await gone(page.locator('#cm-text'))
  const media = await mediaOf(id)
  expect(media).toMatchObject([
    { name: 'dough.jpg', skip: ['youtube'] },
    { name: 'oven.jpg', skip: ['youtube'] },
    { name: 'dough video.mp4', alt: 'Dough in a bowl\nA hot oven', skip: ['x'] },
  ])
  expect(await inLibrary(media[2].id)).toMatchObject({ width: 1920, height: 1080, seconds: 4 })
  expect(errors).toEqual([])
  await page.close()
}, 60_000)

test('only words become a video for YouTube too', async () => {
  const { id } = await c.ok('posts.save', {
    channels: ['x', 'youtube'],
    text: 'Two rules for good bread\n\nGive it time.',
    action: 'draft',
  })
  const page = track(await browser.newPage({ viewport: { width: 390, height: 844 } }))
  await login(page, 'write', 'Phone')
  await page.goto(`${s.base}?post=${id}`)
  await page.getByRole('button', { name: 'Make a video of the text for YouTube' }).click()
  const words = page.getByRole('dialog', { name: 'Picture of the text' })
  await words.getByRole('button', { name: 'One for each paragraph' }).click()
  await words.getByRole('button', { name: 'Go on to the video' }).click()
  const dialog = page.getByRole('dialog', { name: 'Video of the photos' })
  await see(dialog.getByText('1 of 2'))
  await shot(page, 'text-video')
  await dialog.getByRole('button', { name: '2 s', exact: true }).click()
  await dialog.getByRole('button', { name: 'Make a video of 4 seconds' }).click()
  await gone(dialog)
  await see(page.getByText('Only on YouTube', { exact: true }))
  await page.getByRole('button', { name: 'Save draft' }).click()
  await gone(page.locator('#cm-text'))
  // The pictures were only for the video.
  expect(await mediaOf(id)).toMatchObject([
    { kind: 'video', alt: 'Two rules for good bread\nGive it time.', skip: ['x'] },
  ])
  expect(errors).toEqual([])
  await page.close()
}, 60_000)

test('with your voice under them, for every channel, and the photos come back with Undo', async () => {
  const { id, page, dialog } = await draft(['x', 'facebook'])
  await page.getByRole('button', { name: 'Make a video of them' }).click()
  await dialog.locator('input[type=file]').setInputFiles(join(import.meta.dir, 'voice.m4a'))
  await see(dialog.getByText('The photos share the length of voice.m4a.'))
  await shot(page, 'photo-video-voice')
  await dialog.getByRole('button', { name: 'Make the video' }).click()
  await gone(dialog)
  await see(page.getByText('The video is in, without the photos'))
  await page.getByRole('button', { name: 'Undo' }).click()
  await see(page.getByText('oven.jpg').first())
  expect(await page.getByText('dough video.mp4').count()).toBe(0)
  await page.getByRole('button', { name: 'Make a video of them' }).click()
  await dialog.locator('input[type=file]').setInputFiles(join(import.meta.dir, 'voice.m4a'))
  await dialog.getByRole('button', { name: 'Make the video' }).click()
  await gone(dialog)
  await page.getByRole('button', { name: 'Save draft' }).click()
  await gone(page.locator('#cm-text'))
  const [film, ...more] = await mediaOf(id)
  expect(more).toEqual([])
  // As long as the voice.
  expect(await inLibrary(film.id)).toMatchObject({
    kind: 'video',
    width: 1080,
    height: 1920,
    seconds: expect.closeTo(3.2, 0),
  })
  expect(errors).toEqual([])
  await page.close()
}, 60_000)

test('with your voice, recorded while you turn the photos', async () => {
  const { id, page, dialog } = await draft(['x', 'facebook'])
  const voice = await Bun.file(join(import.meta.dir, 'voice.m4a')).bytes()
  // This Chromium has no microphone and makes no AAC: what it records is this voice of 3 seconds.
  await page.evaluate((base64) => {
    const sound = Uint8Array.from(atob(base64), (x) => x.charCodeAt(0))
    let stopped = 0
    const track = { stop: () => stopped++ }
    class Recorder extends EventTarget {
      static isTypeSupported = () => true
      mimeType = 'audio/mp4'
      state = 'inactive'
      start() {
        this.state = 'recording'
      }
      stop() {
        this.state = 'inactive'
        const data = new Blob([sound])
        this.dispatchEvent(Object.assign(new Event('dataavailable'), { data }))
        this.dispatchEvent(new Event('stop'))
      }
    }
    const getUserMedia = async () => ({ getTracks: () => [track] })
    Object.assign(window, { MediaRecorder: Recorder, released: () => stopped })
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia } })
  }, voice.toBase64())
  await page.getByRole('button', { name: 'Make a video of them' }).click()
  await dialog.getByRole('button', { name: 'Record your voice' }).click()
  await see(dialog.getByText('Go to the next photo when you want it to show.'))
  await shot(page, 'photo-video-recording')
  expect(await dialog.getByRole('button', { name: 'Make the video' }).isDisabled()).toBe(true)
  await see(dialog.getByText(/^0:01/))
  await dialog.getByRole('button', { name: 'Next picture' }).click()
  await dialog.getByRole('button', { name: 'Stop recording' }).click()
  await see(dialog.getByText('The photos change when you changed them.'))
  // The microphone is free again.
  expect(await page.evaluate('released()')).toBe(1)
  await shot(page, 'photo-video-recorded')
  await dialog.getByRole('button', { name: 'Make the video' }).click()
  await gone(dialog)
  await page.getByRole('button', { name: 'Save draft' }).click()
  await gone(page.locator('#cm-text'))
  const [film] = await mediaOf(id)
  expect(await inLibrary(film.id)).toMatchObject({
    kind: 'video',
    seconds: expect.closeTo(3.2, 0),
  })
  expect(errors).toEqual([])
  await page.close()
}, 60_000)

test('a browser that cannot make one says so', async () => {
  const { page, dialog } = await draft(['x', 'facebook'])
  // Firefox on some systems has no H.264.
  await page.evaluate(() => {
    const no = async (config: VideoEncoderConfig) => ({ supported: false, config })
    Object.assign(VideoEncoder, { isConfigSupported: no })
  })
  await page.getByRole('button', { name: 'Make a video of them' }).click()
  await dialog.getByRole('button', { name: 'Make a video of 6 seconds' }).click()
  await see(page.getByText('This browser cannot make a video. Open Wingpost in Safari or Chrome.'))
  await see(dialog)
  await page.close()
})
