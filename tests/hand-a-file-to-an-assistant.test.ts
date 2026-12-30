// "Post this photo", said in a chat: how the file gets from there to the library.
import { describe, expect, test } from 'bun:test'

import { devices } from 'playwright'

import { browser, errors, openBrowser, s, see, shot, track } from './browser'
import { type Client, mcpClient, mp4, photo, PNG, signIn } from './harness'

openBrowser()

let c: Client, ask: ReturnType<typeof mcpClient>
const ready = async () => {
  if (c) return
  c = await signIn(s, 'full', 'Laptop')
  await c.ok('settings.finishSetup')
  const { token } = await c.ok('tokens.create', { name: 'Claude', scope: 'draft' })
  ask = mcpClient(s.base, token)
}
const add = async (input: object) =>
  (await ask('tools/call', { name: 'upload_media', arguments: input })).body.result
const files = async () => (await c.ok('media.list')).items.map((x: any) => x.name)

describe('handing a file to an assistant', () => {
  test('a photo attached in ChatGPT goes to the library', async () => {
    await ready()
    const { tools } = (await ask('tools/list')).body.result
    const tool = tools.find((t: any) => t.name === 'upload_media')
    // What ChatGPT asks of a tool that takes files.
    expect(tool._meta).toEqual({ 'openai/fileParams': ['file'] })
    const { file } = tool.inputSchema.properties
    expect(Object.keys(file.properties)).toEqual([
      'download_url',
      'file_id',
      'mime_type',
      'file_name',
    ])
    expect(file.required).toEqual(['download_url', 'file_id'])
    const got = await add({
      name: 'Cake',
      alt: 'A cake',
      file: { download_url: 'https://files.example/dot.png?sig=1', file_id: 'file_1' },
    })
    expect(got.isError).toBeFalsy()
    expect(await files()).toEqual([got.structuredContent.name])
  })

  test('where a chat cannot pass files on, you add them on a page it links to, without signing in', async () => {
    await ready()
    const { page: link, or } = (await add({ name: 'photo.jpg' })).structuredContent
    expect(or).toContain('list_media')
    const page = track(await (await browser.newContext(devices['iPhone 13'])).newPage())
    await page.goto(link)
    await see(page.getByRole('main'), 'Claude asked for them.')
    const choose = async (...list: [string, Uint8Array, string][]) => {
      const picker = page.waitForEvent('filechooser')
      await page.getByRole('button', { name: /^(Choose files|Add more)$/ }).click()
      await (
        await picker
      ).setFiles(list.map(([name, b, mimeType]) => ({ name, mimeType, buffer: Buffer.from(b) })))
    }
    await choose(['cake.png', photo(40, 40), 'image/png'], ['oven.mp4', mp4(5), 'video/mp4'])
    await see(page.getByRole('list', { name: 'Added' }), 'oven.mp4')
    await see(page.getByRole('main'), 'Go back to your chat and say that they are added.')
    await choose(['more.png', photo(41, 41), 'image/png'])
    await see(page.getByRole('list', { name: 'Added' }), 'more.png')
    await shot(page, 'add-files')
    // The assistant finds them, newest first.
    const { items: list } = (
      await ask('tools/call', { name: 'list_media', arguments: { limit: 3 } })
    ).body.result.structuredContent
    expect(list.map((x: any) => x.name)).toEqual(['more.png', 'oven.mp4', 'cake.png'])
    const log = await c.ok<any[]>('audit.list', { action: 'media.*' })
    expect(log[0]).toMatchObject({ summary: 'Uploaded more.png' })
    expect(log[0].actor).toContain('Claude')
    expect(JSON.stringify(await c.ok('audit.list', {}))).not.toContain('/u/')

    // On a computer they are dropped on the page or pasted too.
    const desk = track(await (await browser.newContext()).newPage())
    await desk.goto(link)
    await see(desk.getByText('You can also drop or paste them here.'))
    expect(await page.getByText('You can also drop').isVisible()).toBe(false)
    for (const [name, how] of [
      ['dropped.png', 'drop'],
      ['pasted.png', 'paste'],
    ]) {
      await desk.evaluate(
        ([name, how, bytes]) => {
          const data = new DataTransfer()
          data.items.add(new File([Uint8Array.from(bytes)], name, { type: 'image/png' }))
          const init = { bubbles: true, cancelable: true }
          document.body.dispatchEvent(
            how === 'drop'
              ? new DragEvent('drop', { ...init, dataTransfer: data })
              : new ClipboardEvent('paste', { ...init, clipboardData: data }),
          )
        },
        [name, how, [...photo(42, 42)]] as const,
      )
      await see(desk.getByRole('list', { name: 'Added' }), name)
    }
    await desk.context().close()

    // The link opens nothing else: not a file, not the cover of another one.
    const pass = link.split('/u/')[1]
    const send = async (path: string, body: BodyInit) =>
      (await fetch(`${s.base}${path}`, { method: 'POST', body })).status
    const old = (await c.ok('media.list')).items.at(-1)
    expect(await send(`api/media/${old.id}/still?pass=${pass}`, PNG)).toBe(401)
    expect((await fetch(`${s.base}${old.path}?pass=${pass}`)).status).toBe(401)
    expect(await send('api/media?name=x.png&pass=wrong', PNG)).toBe(400)

    // Once the tool is turned off, the link is over.
    await c.ok('mcp.setTool', { id: 'upload_media', on: false })
    expect(await send(`api/media?name=x.png&pass=${pass}`, PNG)).toBe(400)
    await page.reload()
    await see(page.getByRole('main'), 'This link does not work any more.')
    await c.ok('mcp.setTool', { id: 'upload_media', on: true })
    await page.context().close()
    expect(errors).toEqual([])
  })
})
