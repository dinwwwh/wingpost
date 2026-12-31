// A text too long for a plain message on Telegram goes as a rich one, and looks the same.
import { expect, test } from 'bun:test'

import { browser, errors, login, openBrowser, s, see, shot, track, up } from './browser'
import { type Client, connectTelegram, signIn, uploadPng, waitForPost } from './harness'

openBrowser()

let c: Client
const ready = async () => {
  if (c) return c
  c = await signIn(s, 'full', 'Laptop')
  await connectTelegram(c)
  await c.ok('settings.finishSetup')
  return c
}
const sent = () =>
  up
    .find((x) => x.host === 'api.telegram.org' && /\/(send|edit)/.test(x.path))
    .map((x) => ({ how: x.path.split('/').at(-1), ...x.body }))
const send = async (post: object) => {
  const c = await ready()
  up.clear()
  const p = await c.ok('posts.save', { action: 'now', channels: ['telegram'], ...post })
  return waitForPost(c, p.id, 'published')
}

const long = 'Rye & wheat, <3. '.repeat(300).trim()
const asHtml = 'Rye &amp; wheat, &lt;3. '.repeat(300).trim()

test('a long text goes out as one message, with its bold words, links, quotes and code', async () => {
  await send({
    text: `**Our story**\nin *two **big** parts*\n\n${long}\n\n> Bread is time\n> and salt\n\nRead [the rest](https://bakery.example/?a=1&b=2)\n\`\`\`\nflour  500\nwater  350\n\`\`\`\n\nBye`,
  })
  const [m, ...more] = sent()
  expect(more).toEqual([])
  expect(m.how).toBe('sendRichMessage')
  expect(m.rich_message.html).toBe(
    `<p><b>Our story</b><br>in <i>two </i><b><i>big</i></b><i> parts</i><br><br>${asHtml}</p><blockquote>Bread is time<br>and salt</blockquote><p>Read <a href="https://bakery.example/?a=1&amp;b=2">the rest</a></p><pre>flour  500\nwater  350</pre><p>Bye</p>`,
  )
})

test('a list of 600 short lines with room between them goes out too', async () => {
  await send({ text: 'Rye bread\n\n'.repeat(600).trim() })
  expect(sent()).toHaveLength(1)
})

test('with a photo, the photo goes first; behind a warning all of it is covered', async () => {
  const c = await ready()
  const p = await send({ text: long, media: [await uploadPng(c, 'loaf.png')] })
  expect(sent().map((x) => x.how)).toEqual(['sendPhoto', 'sendRichMessage'])
  // Its words can still be changed, also to fewer.
  up.clear()
  await c.ok('posts.reword', { id: p.id, channels: ['telegram'], text: `${long} Fresh` })
  await c.ok('posts.reword', { id: p.id, channels: ['telegram'], text: 'Short now' })
  const [first, second] = sent()
  expect([first.how, second.how]).toEqual(['editMessageText', 'editMessageText'])
  expect(first.rich_message.html).toBe(`<p>${asHtml} Fresh</p>`)
  expect(second.text).toBe('Short now')

  await send({ text: `${long}\n\nThe end`, warning: 'Plot' })
  expect(sent()[0].rich_message.html).toBe(
    `<p>Plot<br><br><tg-spoiler>${asHtml}<br><br>The end</tg-spoiler></p>`,
  )
})

test('the composer says that a text this long needs a newer app', async () => {
  const c = await ready()
  const page = track(await browser.newPage({ viewport: { width: 1280, height: 1100 } }))
  await login(page, 'write', 'Desk')
  const draft = await c.ok('posts.save', { action: 'draft', channels: ['telegram'], text: long })
  await page.goto(`${s.base}?post=${draft.id}`)
  const note = page.getByText('needs an app from June 2026 or later')
  await see(note)
  await shot(page, 'long-text-on-telegram')
  await page.locator('#cm-text').fill('Short')
  await note.waitFor({ state: 'detached' })

  // Also when a content warning in front makes it too long for a plain message.
  for (const warning of [null, 'Plot']) {
    const d = await c.ok('posts.save', {
      action: 'draft',
      channels: ['telegram'],
      text: 'a'.repeat(4096),
      warning,
    })
    await page.goto(`${s.base}?post=${d.id}`)
    await page.locator('#cm-text').waitFor()
    if (warning) await see(note)
    else expect(await note.count()).toBe(0)
  }

  // Also when the words of a post that is out get longer.
  const out = await send({ text: 'Rye bread' })
  await page.goto(`${s.base}?post=${out.id}`)
  await page.getByRole('button', { name: 'Edit text' }).click()
  await page.locator('.reword textarea').fill(long)
  await see(note)
  await page.close()
  expect(errors).toEqual([])
})
