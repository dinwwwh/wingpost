// The summary of an article: what lists of articles and search engines show under its title.
import { beforeAll, describe, expect, test } from 'bun:test'

import { nsecEncode } from 'nostr-tools/nip19'

import { browser, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  connectMicropub,
  connectWordPressCom,
  signIn,
  waitForPost,
} from './harness'
import { GHOST_KEY, nostrKey } from './upstream'

openBrowser()

const summary = 'Three days of work & two minutes of reading.'
const note = () => up.state.nostr.events.findLast((e) => e.kind === 30023)!
const there: Record<string, () => unknown> = {
  'wordpress-com': () =>
    up
      .find((x) => x.path.endsWith('/posts') && x.body?.status === 'publish')
      .at(-1)!
      .body.excerpt?.replace('&amp;', '&'),
  'ghost': () => up.state.gh.posts[0].custom_excerpt,
  'micropub': () => up.state.mp.posts[0].summary?.[0],
  'devto': () => up.state.dev.articles[0].description,
  'nostr': () => note().tags.find((t) => t[0] === 'summary')?.[1],
  'bluesky': () => [...up.state.bskyArticles.values()].at(-1)!.value.description,
  'buttondown': () => up.state.bd.emails[0].description,
}

let c: Client
beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await c.ok('settings.finishSetup')
  await c.ok('settings.savePublicUrl', { url: 'https://post.example' })
  await connectAll(c)
  await connectMicropub(c)
  await connectWordPressCom(c)
  for (const [platform, keys] of Object.entries({
    ghost: { site: 'ghost.example', adminKey: GHOST_KEY },
    devto: { apiKey: 'dev-key' },
    nostr: { privateKey: nsecEncode(nostrKey('ana')) },
    buttondown: { apiKey: 'bd-key' },
  })) {
    await c.ok('channels.add', { platform })
    await c.ok('channels.saveKeys', { id: platform, keys })
    expect(await c.ok('channels.test', { id: platform })).not.toHaveProperty('error')
  }
})

describe('the summary of an article', () => {
  const text = 'Rye bread\n\nIt takes three days.'

  test('goes along to every blog, and only there', async () => {
    const { id } = await c.ok('posts.save', {
      channels: [...Object.keys(there), 'facebook'],
      text,
      summary: ` ${summary.replace(' & ', ' &\n')} `,
      asArticle: true,
      action: 'now',
    })
    await waitForPost(c, id, 'published')
    for (const [name, said] of Object.entries(there))
      expect([name, said()]).toEqual([name, summary])
    const sent = up.find((x) => x.path.endsWith('/feed') && x.method === 'POST').at(-1)!
    expect(JSON.stringify(sent.body)).not.toContain('two minutes')
    // It stays when the words change.
    await c.ok('posts.reword', { id, channels: ['nostr'], text: `${text} At least.` })
    expect(note().content).toContain('At least.')
    expect(there.nostr()).toBe(summary)
    // It is found by it.
    expect(await c.ok('posts.list', { q: 'two minutes' })).toHaveLength(1)
  })

  test('without one, none is made up', async () => {
    const { id } = await c.ok('posts.save', {
      channels: Object.keys(there),
      text: 'Oat bread\n\nIt takes a day.',
      asArticle: true,
      action: 'now',
    })
    await waitForPost(c, id, 'published')
    // dev.to takes the first words.
    for (const [name, said] of Object.entries(there))
      expect([name, said()]).toEqual([name, name === 'devto' ? 'It takes a day.' : undefined])
  })

  test('is written under More options, and the preview shows it', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1100 } }))
    const { id } = await c.ok('posts.save', { channels: ['ghost'], text, action: 'draft' })
    await login(page, 'write', 'Desk')
    await page.goto(`${s.base}?post=${id}`)
    await page.getByRole('button', { name: 'More options' }).click()
    await page.getByRole('button', { name: 'Summary', exact: true }).click()
    await page.getByRole('textbox', { name: 'Summary' }).fill(summary)
    await see(page.locator('.pv-article'), summary)
    await shot(page, 'article-summary')
    await page.getByRole('button', { name: 'Save draft' }).click()
    await see(page.locator('.toast').first(), 'Draft saved')
    expect((await c.ok('posts.get', { id })).summary).toBe(summary)
    const long = { channels: ['ghost'], text, summary: 'x'.repeat(301), action: 'draft' }
    expect(await c.err('posts.save', long)).toContain('A summary takes at most 300 characters.')
    await page.close()
  })
})
