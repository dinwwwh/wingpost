// Subtitles for a video, for people who watch without sound.
import { describe, expect, test } from 'bun:test'

import { browser, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectLinkedIn,
  connectZernio,
  FILM,
  mcpClient,
  signIn,
  until,
  upload,
  uploadPng,
  waitForPost,
} from './harness'

openBrowser()

let c: Client
const SRT = `1
00:00:00,500 --> 00:00:01,800
Good morning!

2
00:00:02,000 --> 00:00:03,000
Bread is <I>ready</I>.
`
/** As it goes out: some programs write their marks large. */
const SAME = SRT.replaceAll('I>', 'i>')
const VTT = `WEBVTT - made by hand

NOTE not for viewers

STYLE
::cue { color: red }

intro
00:00.500 --> 00:01.800 align:start position:10%
<v Anna>Good morning!</v>

00:02.000 --> 00:03.000
Bread is <i>ready</i>.
`

/** The subtitles Facebook got. */
const onFacebook = () => up.find((x) => /^\/v[\d.]+\/v\d+\/captions$/.test(x.path))
/** Posts the film and returns the post once it is out, with what each platform was sent. */
async function send(id: string, channels: string[]) {
  up.clear()
  const p = await c.ok('posts.save', {
    channels,
    text: `Out of the oven ${Bun.randomUUIDv7()}`,
    media: [{ id }],
    action: 'now',
  })
  const post = await waitForPost(c, p.id, 'published')
  return { post, sent: (end: string) => up.find((x) => x.path.endsWith(end) && !!x.body) }
}
const subtitles = async (id: string) =>
  (
    await fetch(`${s.base}${(await film(id)).path}?subtitles`, { headers: { cookie: c.cookie } })
  ).text()
const film = async (id: string) => (await c.ok('media.list')).items.find((m: any) => m.id === id)

describe('subtitles', () => {
  test('a file with them is added in Media, in its language, and shows in the player there', async () => {
    c = await signIn(s, 'full', 'API')
    await c.ok('settings.finishSetup')
    await connectAll(c)
    await connectLinkedIn(c)
    const { id } = await upload(c, FILM, 'oven.mp4')
    const page = track(
      await browser.newPage({ viewport: { width: 1280, height: 900 }, locale: 'de' }),
    )
    await login(page, 'full', 'Studio')
    await page.goto(s.base + 'media')
    await page.locator('.mtile', { hasText: 'oven.mp4' }).click()
    const side = page.locator('.med-side')
    const add = async (name: string, text: string | Buffer) => {
      // One at a time: the last one is done once its button can be pressed again.
      await see(side.getByRole('button', { name: 'Add an .srt or .vtt file', disabled: false }))
      await side.getByLabel('Subtitle file').setInputFiles({
        name,
        mimeType: 'text/plain',
        buffer: Buffer.from(text as string),
      })
    }
    await add('notes.srt', 'Buy flour')
    await see(
      page.locator('.toast'),
      'There are no subtitles in this file. Pick an .srt or .vtt file.',
    )
    // The name says which language.
    await add('oven.en.vtt', VTT)
    await see(page.locator('.toast', { hasText: 'Subtitles added, in English' }))
    const lang = side.getByRole('combobox', { name: 'Subtitles' })
    expect(await lang.inputValue()).toBe('en')
    const shown = () =>
      side
        .locator('video')
        .evaluate((v: HTMLVideoElement) =>
          [...(v.textTracks[0]?.cues ?? [])].map((x) => [x.startTime, (x as VTTCue).text]),
        )
    await until(async () => (await shown()).length)
    expect(await shown()).toEqual([
      [0.5, 'Good morning!'],
      [2, 'Bread is <i>ready</i>.'],
    ])
    await shot(page, 'subtitles')
    await lang.selectOption('French')
    await until(async () => (await film(id)).subtitlesIn === 'fr')
    await side.getByRole('button', { name: 'Remove', exact: true }).click()
    await see(side.getByRole('button', { name: 'Add an .srt or .vtt file' }))
    expect((await film(id)).subtitlesIn).toBeNull()
    // Neither the name nor the letters say it: the language of the browser. Windows may keep it as UTF-16.
    await add('oven.srt', Buffer.from(`\uFEFF${SRT}`, 'utf16le'))
    await until(async () => (await film(id)).subtitlesIn === 'de')
    await page.close()
    const log = await c.ok<any[]>('audit.list', { action: 'media.subtitles' })
    expect(log.map((x) => x.summary)).toEqual([
      'Added subtitles to oven.mp4 (German)',
      'Removed the subtitles of oven.mp4',
      'Changed the subtitles of oven.mp4 (French)',
      'Added subtitles to oven.mp4 (English)',
    ])
  })

  test('files that other apps write in their own way keep every word', async () => {
    const { id } = await upload(c, FILM, 'odd.mp4')
    for (const [text, shown] of [
      // No empty line before the second, one between the words of the third, and short times.
      [
        '1\r\n00:00:00,100 --> 00:00:00,900\r\nOne\r\n2\r\n00:00:01,5 --> 00:00:02\r\nTwo\r\n\r\n3\r\n0:0:2,500-->0:0:3,000\r\n\r\nThree\r\n\r\nand more\r\n',
        '1\n00:00:00.100 --> 00:00:00.900\nOne\n\n2\n00:00:01.500 --> 00:00:02.000\nTwo\n\n3\n00:00:02.500 --> 00:00:03.000\nThree\nand more\n',
      ],
      // From YouTube. In WebVTT, "&" and "<" have a sign of their own.
      [
        '0:00:00.599,0:00:01.160\n>> ANNA: Bread & butter\n\n0:00:01.160,0:00:02.770\nI <3 it\n>> BEN: Me too\n',
        '1\n00:00:00.599 --> 00:00:01.160\n>> ANNA: Bread &amp; butter\n\n2\n00:00:01.160 --> 00:00:02.770\nI &lt;3 it\n>> BEN: Me too\n',
      ],
      [
        'WEBVTT\nKind: captions\n\n00:00.000 --> 00:01.000\nSalt &amp; oil\n\nNOTE not\nshown\n\nlast\n00:01.000 --> 00:02.000\nNOTE this\n',
        '1\n00:00:00.000 --> 00:00:01.000\nSalt &amp; oil\n\n2\n00:00:01.000 --> 00:00:02.000\nNOTE this\n',
      ],
      // Times that are spoken.
      [
        '1\n00:00:00,000 --> 00:00:01,000\nWhen do you open?\n10:30, 11:30\n',
        '1\n00:00:00.000 --> 00:00:01.000\nWhen do you open?\n10:30, 11:30\n',
      ],
      // What YouTube heard by itself: each line comes three times.
      [
        'WEBVTT\nKind: captions\nLanguage: en\n\n00:00:00.160 --> 00:00:01.000 align:start position:0%\n \nhello<00:00:00.560><c> everyone</c>\n\n00:00:01.000 --> 00:00:01.010 align:start position:0%\nhello everyone\n \n\n00:00:01.010 --> 00:00:02.000 align:start position:0%\nhello everyone\nhello<00:00:01.500><c> everyone</c>\n\n00:00:02.000 --> 00:00:02.010 align:start position:0%\nhello everyone\n \n\n00:00:02.010 --> 00:00:03.000 align:start position:0%\nhello everyone\nbread\n',
        '1\n00:00:00.160 --> 00:00:01.000\nhello everyone\n\n2\n00:00:01.010 --> 00:00:02.000\nhello everyone\n\n3\n00:00:02.010 --> 00:00:03.000\nbread\n',
      ],
    ]) {
      await c.ok('media.setSubtitles', { id, to: { lang: 'en', text } })
      expect(await subtitles(id)).toBe(`WEBVTT\n\n${shown}`)
    }
  })

  test('they go out with the video on X, Bluesky, Facebook and LinkedIn', async () => {
    const { id } = await upload(c, FILM, 'crust.mp4')
    await c.ok('media.setSubtitles', { id, to: { lang: 'en', text: SRT.replaceAll('\n', '\r\n') } })
    const { post, sent } = await send(id, ['x', 'bluesky', 'facebook', 'linkedin'])
    expect(post.targets.map((t: any) => t.error)).toEqual([null, null, null, null])
    const [onX] = Object.values<any>(up.state.xMedia).filter((m) => m.subtitles)
    expect(onX).toMatchObject({
      media_category: 'tweet_video',
      subtitles: { language_code: 'EN', display_name: 'English' },
    })
    expect(up.state.xMedia[onX.subtitles.id]).toMatchObject({
      media_type: 'text/srt',
      total_bytes: SRT.length,
    })
    const [{ body: bluesky }] = sent('repo.createRecord')
    expect(bluesky.record.embed.captions).toEqual([{ lang: 'en', file: expect.anything() }])
    const [{ body: facebook }] = onFacebook()
    expect(facebook.default_locale).toBe('en_US')
    expect(await facebook.captions_file.text()).toBe(SAME)
    const linkedin = up.find((x) => x.path === '/dms-uploads/captions')
    expect(linkedin[0].method).toBe('POST')
    expect(await linkedin[0].body.file.text()).toBe(SAME)
  })

  test('in another language they go where that is taken, and LinkedIn gets the video alone', async () => {
    const { id } = await upload(c, FILM, 'banh-mi.mp4')
    await c.ok('media.setSubtitles', { id, to: { lang: 'vi', text: VTT } })
    await send(id, ['facebook', 'linkedin'])
    expect(onFacebook()[0].body.default_locale).toBe('vi_VN')
    expect(up.find((x) => x.path === '/dms-uploads/captions')).toEqual([])
  })

  test('a platform that does not take them gets the video without, and the post says so', async () => {
    const { id } = await upload(c, FILM, 'long.mp4')
    // More than Bluesky takes.
    const text = SRT.replace('Good morning!', 'Good morning! '.repeat(1500))
    await c.ok('media.setSubtitles', { id, to: { lang: 'en', text } })
    const no = { status: 400, body: { error: { message: 'No' } }, method: 'POST' }
    Object.assign(up.fail, {
      'api.x.com/2/media/subtitles': no,
      '/captions': { ...no, times: 9 },
      'www.linkedin.com/dms-uploads/captions': no,
    })
    const { post, sent } = await send(id, ['x', 'bluesky', 'facebook', 'linkedin'])
    for (const key of [
      'api.x.com/2/media/subtitles',
      '/captions',
      'www.linkedin.com/dms-uploads/captions',
    ])
      delete up.fail[key]
    const said = Object.fromEntries(post.targets.map((t: any) => [t.channelId, t.error]))
    expect(said).toEqual({
      x: 'X: The subtitles were left off.',
      bluesky: 'Bluesky: The subtitles were left off. They have 22 KB, and Bluesky takes 20 KB.',
      facebook: 'Facebook: The subtitles were left off. Add them on Facebook.',
      linkedin: 'LinkedIn: The subtitles were left off.',
    })
    expect(sent('repo.createRecord')[0].body.record.embed.captions).toBeUndefined()
  })

  test('when two things are left off, the post names both', async () => {
    const { id } = await upload(c, FILM, 'glaze.mp4')
    await c.ok('media.setSubtitles', { id, to: { lang: 'en', text: SRT } })
    const no = { status: 403, body: { error: { message: 'No', code: 10 } }, method: 'POST' }
    Object.assign(up.fail, { '/captions': no, '/v27.0/555_': { ...no, times: 2 } })
    const p = await c.ok('posts.save', {
      channels: ['facebook'],
      text: 'The glaze',
      media: [{ id }],
      ai: true,
      action: 'now',
    })
    expect((await waitForPost(c, p.id, 'published')).targets[0].error).toBe(
      'Facebook: The subtitles were left off. Add them on Facebook. The “made with AI” label was left off. Add it on Facebook.',
    )
  })

  test('through Zernio they go out too', async () => {
    await connectZernio(c)
    const { id } = await upload(c, FILM, 'dough.mp4')
    await c.ok('media.setSubtitles', { id, to: { lang: 'en', text: SRT } })
    await send(id, ['zernio-x'])
    expect(up.state.zPosts.at(-1).mediaItems).toEqual([
      expect.objectContaining({
        type: 'video',
        subtitles: [{ url: expect.stringContaining('zernio'), language: 'en' }],
      }),
    ])
    expect(up.state.zUploads.at(-1)).toMatchObject({
      name: 'subtitles.srt',
      type: 'application/x-subrip',
    })
  })

  test('they are added in the composer too, under the preview of a platform that shows them', async () => {
    const { id } = await upload(c, FILM, 'rolls.mp4')
    const p = await c.ok('posts.save', {
      channels: ['bluesky'],
      text: 'Rolls',
      media: [{ id }],
      action: 'draft',
    })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Kitchen')
    await page.goto(`${s.base}?post=${p.id}`)
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Subtitle file').setInputFiles({
      name: 'rolls.srt',
      mimeType: 'text/plain',
      buffer: Buffer.from(
        SRT.replace('Good morning!', 'こんにちは。').replace(/Bread.*/, 'パンです。'),
      ),
    })
    const lang = dialog.getByRole('combobox', { name: 'Subtitles' })
    await see(lang)
    // Its letters say it.
    expect(await lang.inputValue()).toBe('ja')
    await shot(page, 'subtitles-in-post')
    // They are the file's, not a change to the post still to save.
    await page.keyboard.press('Escape')
    await gone(dialog)
    expect((await film(id)).subtitlesIn).toBe('ja')
    await page.close()
  })

  test('only a video has them, in a file that can be read', async () => {
    const { id } = await uploadPng(c)
    const to = { lang: 'en', text: SRT }
    expect(await c.err('media.setSubtitles', { id, to })).toContain('Only a video has subtitles.')
    const clip = await upload(c, FILM, 'flour.mp4')
    expect(
      await c.err('media.setSubtitles', { id: clip.id, to: { lang: 'en', text: `${SRT}\uFFFD` } }),
    ).toContain('Save the file as UTF-8')
    expect(await c.err('media.setSubtitles', { id: clip.id, to: { lang: 'en' } })).toContain(
      'This video has no subtitles yet.',
    )
    // Asked for by the player only where there are any; without a sign-in, not at all.
    await c.ok('media.setSubtitles', { id: clip.id, to })
    expect(await subtitles(clip.id)).toStartWith('WEBVTT\n\n1\n00:00:00.500 --> 00:00:01.800\n')
    expect((await fetch(`${s.base}${(await film(clip.id)).path}?subtitles`)).status).toBe(401)
  })

  test('an AI agent adds a video with its subtitles', async () => {
    const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'draft' })
    const m = mcpClient(s.base, token)
    const add = async (text: string) =>
      (
        await m('tools/call', {
          name: 'upload_media',
          arguments: {
            name: 'agent.mp4',
            data_base64: FILM.toString('base64'),
            subtitles: { language: 'en', text },
          },
        })
      ).body.result
    expect((await add('Nothing')).content[0].text).toContain('There are no subtitles in this file.')
    expect((await c.ok('media.list')).items.some((x: any) => x.name === 'agent.mp4')).toBe(false)
    const { id } = (await add(SRT)).structuredContent
    expect((await film(id)).subtitlesIn).toBe('en')
  })
})
