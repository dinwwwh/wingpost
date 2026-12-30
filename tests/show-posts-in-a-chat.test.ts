// Claude, ChatGPT and other AI apps can show a page of ours in the chat (MCP Apps).
import { describe, expect, test } from 'bun:test'

import { browser, errors, openBrowser, s, see, shot, track } from './browser'
import {
  type Client,
  connectAll,
  mcpClient,
  photo,
  sendStill,
  signIn,
  until,
  upload,
  uploadMp4,
} from './harness'

openBrowser()

const asText = (v: unknown) => JSON.stringify(v).replaceAll('<', '\\u003c')
/**
 * A chat, as such an app makes it: the page sits in a closed frame, may load only from where it
 * said (Claude: from nowhere), and is told what the tool answered once it has said hello.
 */
const chat = (html: string, domains: string[], answer: object, again?: object) => {
  const from = domains.join(' ')
  const rule = `default-src 'none'; script-src 'unsafe-inline' ${from}; style-src 'unsafe-inline' ${from}; img-src data: ${from}; font-src ${from}; media-src ${from}; connect-src 'none'; frame-src 'none'; base-uri 'self'`
  const inFrame = html.replace(
    '<head>',
    `<head><meta http-equiv="Content-Security-Policy" content="${rule}">`,
  )
  return `<!doctype html><title>Chat</title><style>body{font:16px sans-serif;max-width:720px;margin:24px auto;padding:0 12px}iframe{width:100%;height:1px;border:1px solid #ddd;border-radius:12px}</style>
<p>Here is the post on each channel:</p>
<iframe title="Wingpost" sandbox="allow-scripts"></iframe>
<script>
const frame = document.querySelector('iframe')
const send = (m) => frame.contentWindow.postMessage({ jsonrpc: '2.0', ...m }, '*')
window.opened = []
window.asked = []
window.told = []
addEventListener('message', ({ data }) => {
  if (data.method === 'ui/initialize')
    send({ id: data.id, result: { protocolVersion: '2026-01-26', hostInfo: { name: 'chat', version: '1' }, hostCapabilities: { openLinks: {}, updateModelContext: { text: {} } }, hostContext: { theme: 'light' } } })
  if (data.method === 'ui/notifications/initialized') {
    const answer = ${asText(answer)}
    send({ method: 'ui/notifications/tool-input', params: { arguments: answer.input ?? {} } })
    if (!answer.input) send({ method: 'ui/notifications/tool-result', params: answer })
  }
  if (data.method === 'ui/notifications/size-changed') frame.style.height = data.params.height + 'px'
  if (data.method === 'tools/call' && (data.params.name === 'view_media' || ${!again}))
    call(data.params).then((result) => send({ id: data.id, result }))
  else if (data.method === 'tools/call') {
    asked.push(data.params)
    window.answer = () => send({ id: data.id, result: ${asText(again ?? {})} })
  }
  if (data.method === 'ui/update-model-context') { told.push(data.params.content[0].text); send({ id: data.id, result: {} }) }
  if (data.method === 'ui/open-link') { opened.push(data.params.url); send({ id: data.id, result: {} }) }
})
frame.srcdoc = ${asText(inFrame)}
</script>`
}

let c: Client, ask: ReturnType<typeof mcpClient>
const ready = async () => {
  if (c) return
  c = await signIn(s, 'full', 'Laptop')
  await connectAll(c)
  await c.ok('settings.finishSetup')
  const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'read' })
  ask = mcpClient(s.base, token)
}
const shown = async (...ids: string[]) =>
  (await ask('tools/call', { name: 'show_posts', arguments: { ids } })).body.result
/** The chat with the page in it, in a window of its own. */
const openChat = async (answer: object, again?: object, closed = false) => {
  const { tools } = (await ask('tools/list')).body.result
  const uri = tools.find((t: any) => t.name === 'show_posts')._meta.ui.resourceUri
  const [view] = (await ask('resources/read', { uri })).body.result.contents
  expect(view.mimeType).toBe('text/html;profile=mcp-app')
  const host = Bun.serve({
    port: 0,
    fetch: () =>
      new Response(
        chat(view.text, closed ? [] : view._meta.ui.csp.resourceDomains, answer, again),
        {
          headers: { 'content-type': 'text/html; charset=utf-8' },
        },
      ),
  })
  const page = track(await browser.newPage({ viewport: { width: 820, height: 900 } }))
  page.on('close', () => void host.stop(true))
  const calls: string[] = []
  await page.exposeFunction('call', async (params: any) => {
    if (params.name === 'view_media') calls.push(params.arguments.media_id)
    return (await ask('tools/call', params)).body.result
  })
  await page.goto(host.url.href)
  return { page, frame: page.frameLocator('iframe'), calls }
}

describe('a post in the chat of an AI app', () => {
  test('the person sees it as each channel will show it, and can open it here', async () => {
    await ready()
    const pic = await upload(c, photo(400, 300), 'shoes.jpg', 'Red shoes')
    const { id } = await c.ok('posts.save', {
      channels: ['x', 'bluesky'],
      text: 'New shoes, in all sizes',
      overrides: { bluesky: 'New shoes, for the blue sky' },
      media: [{ id: pic.id }],
      action: 'schedule',
      scheduledAt: new Date(Date.now() + 864e5),
    })
    const answer = await shown(id)
    // The AI gets a link to give where nothing can be shown, and not the page's own data.
    expect(JSON.parse(answer.content[0].text)).toEqual({
      posts: [{ id, link: `${s.base}?post=${id}` }],
    })
    const { page, frame } = await openChat(answer)
    await see(frame.getByText('It is planned for tomorrow'))
    await see(frame.getByText('New shoes, in all sizes'))
    const photoSeen = frame.getByAltText('Red shoes')
    await see(photoSeen)
    await until(() => photoSeen.evaluate((el: HTMLImageElement) => el.naturalWidth > 0))
    await shot(page, 'in-chat')
    await frame.getByRole('button', { name: /Bluesky/ }).click()
    await see(frame.getByRole('button', { name: /Bluesky/, pressed: true }))
    await see(frame.getByText('New shoes, for the blue sky'))
    // On a phone it is as tall as what it shows, with nothing cut off.
    const height = () => page.locator('iframe').evaluate((el) => el.clientHeight)
    const wide = await height()
    await page.setViewportSize({ width: 360, height: 740 })
    await until(async () => (await height()) < wide)
    expect(
      await frame
        .locator('html')
        .evaluate((el) => [el.scrollWidth <= el.clientWidth, el.scrollHeight <= el.clientHeight]),
    ).toEqual([true, true])
    // Light or dark as the chat is, whatever the computer is set to.
    const back = () => frame.locator('body').evaluate((el) => getComputedStyle(el).backgroundColor)
    const light = await back()
    expect(Number(light.match(/\d+/)![0])).toBeGreaterThan(200)
    await page.emulateMedia({ colorScheme: 'dark' })
    expect(await back()).toBe(light)
    await page.evaluate(
      `send({ method: 'ui/notifications/host-context-changed', params: { theme: 'dark' } })`,
    )
    await until(async () => (await back()) !== light)
    await shot(page, 'in-chat-phone')
    await frame.getByRole('button', { name: 'Open in Wingpost' }).click()
    await until(() => page.evaluate('opened.length'))
    expect(await page.evaluate('opened')).toEqual([`${s.base}?post=${id}`])
    await page.close()
  })

  test('its photos and videos come through the AI app where that lets nothing load from here', async () => {
    await ready()
    const pic = await upload(c, photo(400, 300), 'hats.jpg', 'Two hats')
    const film = await uploadMp4(c)
    await sendStill(c, film.id, photo(90, 160), 0)
    const add = async (text: string, id: string) =>
      (
        await c.ok('posts.save', {
          channels: ['x', 'bluesky'],
          text,
          media: [{ id }],
          action: 'draft',
        })
      ).id as string
    const ids = [await add('Hats', pic.id), await add('Hats in a film', film.id)]
    const { page, frame, calls } = await openChat(await shown(...ids), undefined, true)
    const seen = frame.getByAltText('Two hats')
    const there = () => seen.evaluate((el: HTMLImageElement) => el.naturalWidth > 0)
    await until(there)
    await shot(page, 'in-a-closed-chat')
    // Asked for once, not again on the next channel.
    await frame.getByRole('button', { name: /Bluesky/ }).click()
    await until(there)
    expect(calls).toEqual([pic.id])
    await frame.getByRole('button', { name: 'Next post' }).click()
    await until(() =>
      frame.locator('video').evaluate((el: HTMLVideoElement) => el.poster.startsWith('data:')),
    )
    expect(calls).toEqual([pic.id, film.id])
    await page.close()
  })

  test('a week of posts is gone through one by one', async () => {
    await ready()
    const day = (n: number) => new Date(Date.now() + n * 864e5)
    const ids: string[] = []
    for (const [n, text] of ['Monday cake', 'Tuesday bread', 'Wednesday tea'].entries())
      ids.push(
        (
          await c.ok('posts.save', {
            channels: n === 1 ? ['bluesky'] : ['x', 'bluesky'],
            text,
            action: 'draft',
            scheduledAt: day(n + 1),
          })
        ).id,
      )
    const { page, frame } = await openChat(await shown(...ids))
    await see(frame.getByText('1 of 3'))
    await see(frame.getByText('Monday cake'))
    await frame.getByRole('button', { name: /Bluesky/ }).click()
    await shot(page, 'week-in-chat')
    const next = frame.getByRole('button', { name: 'Next post' })
    await next.click()
    await see(frame.getByText('Tuesday bread'))
    await next.click()
    await see(frame.getByText('Wednesday tea'))
    // Still on the channel looked at.
    await see(frame.getByRole('button', { name: /Bluesky/, pressed: true }))
    expect(await next.isDisabled()).toBe(true)
    // The assistant knows which one "make this shorter" is about.
    expect((await page.evaluate<string[]>('told')).at(-1)).toBe(
      `The person now looks at the post ${ids[2]}, on Bluesky.`,
    )
    await frame.getByRole('button', { name: 'Open in Wingpost' }).click()
    await until(() => page.evaluate('opened.length'))
    expect(await page.evaluate('opened')).toEqual([`${s.base}?post=${ids[2]}`])
    await page.close()
  })

  test('an old chat opened again shows the post as it is now', async () => {
    await ready()
    const pic = await upload(c, photo(300, 300), 'cap.jpg', 'A cap')
    const { id } = await c.ok('posts.save', {
      channels: ['x'],
      text: 'As now',
      media: [{ id: pic.id }],
      action: 'draft',
    })
    const now = await shown(id)
    const old = structuredClone(now)
    old._meta['wingpost/post'].made -= 2 * 864e5
    const [was] = old._meta['wingpost/post'].posts[0].channels
    const [file] = old._meta['wingpost/post'].posts[0].post.media
    file.path = file.path.replace(/exp=\d+/, 'exp=1')
    was.words = 'As it was'
    // One channel was taken off since.
    old._meta['wingpost/post'].posts[0].channels.push({ ...was, id: 'bluesky', name: 'Gone' })
    const { page, frame } = await openChat(old, now, true)
    await see(frame.getByText('As it was'))
    await frame.getByRole('button', { name: 'Preview on' }).last().click()
    await page.evaluate('answer()')
    await see(frame.getByText('As now'))
    // Its photo too, whose first link has ended.
    const cap = frame.getByAltText('A cap')
    await until(() => cap.evaluate((el: HTMLImageElement) => el.src.startsWith('data:')))
    expect(await page.evaluate('asked')).toEqual([
      { name: 'show_posts', arguments: { ids: [id], page: true } },
    ])
    await page.close()
  })

  test('it is there too where the AI app hands on only part of the answer, or loses it', async () => {
    await ready()
    const { id } = await c.ok('posts.save', { channels: ['x'], text: 'Whole', action: 'draft' })
    const { _meta, ...part } = await shown(id)
    // What the AI reads stays short.
    expect(JSON.stringify(part)).not.toContain('Whole')
    const said = [
      [part, 'Whole'],
      [{ input: { ids: [id] } }, 'Whole'],
      [{ input: { ids: ['gone'] } }, 'Post not found'],
      [{ input: {} }, 'There is no post to show yet. If this stays, ask for it again.'],
    ] as const
    await Promise.all(
      said.map(async ([answer, words]) => {
        const { page, frame } = await openChat(answer)
        await see(frame.getByText(words))
        // It came late after all.
        if (words.startsWith('There')) {
          const params = asText({ ...part, _meta })
          await page.evaluate(`send({ method: 'ui/notifications/tool-result', params: ${params} })`)
          await see(frame.getByText('Whole'))
        }
        await page.close()
      }),
    )
  })

  test('one of a week of posts deleted since does not hide the others', async () => {
    await ready()
    const add = async (text: string) =>
      (await c.ok('posts.save', { channels: ['x'], text, action: 'draft' })).id as string
    const [stays, goes] = [await add('Stays'), await add('Goes')]
    const old = await shown(stays, goes)
    old._meta['wingpost/post'].made -= 2 * 864e5
    await c.ok('posts.remove', { id: goes })
    const now = await shown(stays, goes)
    expect(now.isError).toBe(true)
    const { page, frame } = await openChat(old, now)
    await see(frame.getByText('1 of 2'))
    await page.evaluate('answer()')
    await page.waitForTimeout(300)
    await see(frame.getByText('Stays'))
    await page.close()
  })

  test('a post that cannot be shown says why', async () => {
    await ready()
    const { id } = await c.ok('posts.save', { channels: [], text: 'Nowhere', action: 'draft' })
    const { page, frame } = await openChat(await shown(id))
    await see(frame.getByText('“Nowhere” has no channel yet, so there is nothing to show.'))
    await page.close()
    // Playwright's own script stumbles over the closed frame, and that chat blocks our photos.
    const expected = /'serviceWorker' property|Loading (the image|media) .* violates/
    expect(errors.filter((e) => !expected.test(e))).toEqual([])
  })
})
