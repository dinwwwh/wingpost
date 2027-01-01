// A blog at Micro.blog or Pika, or any website that takes posts through Micropub.
import { beforeAll, describe, expect, test } from 'bun:test'

import { browser, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectMicropub,
  serverDb,
  signIn,
  until,
  uploadPng,
  waitForPost,
} from './harness'

openBrowser()

let c: Client
beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await c.ok('settings.finishSetup')
})
const mp = () => up.state.mp
const publish = async (text: string, more: object = {}, status = 'published') => {
  const { id } = await c.ok('posts.save', { channels: ['micropub'], text, action: 'now', ...more })
  return waitForPost(c, id, status)
}

describe('a blog that takes Micropub', () => {
  test('connects with its address and a token', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await login(page, 'full', 'Desk')
    await page.goto(`${s.base}settings/channels`)
    await page.getByRole('button', { name: 'Micropub', exact: true }).click()
    const about = page.locator('.chan-detail')
    const test = page.getByRole('button', { name: /^(Save and test|Test connection)$/ })
    await page.getByLabel('Website').fill('micro.example')
    await page.getByLabel('Token').fill('wrong')
    mp().says = 'nothing'
    await test.click()
    await see(about, 'micro.example does not say where it takes posts from apps')
    mp().says = 'page'
    await test.click()
    await see(about, 'micro.example does not take this token.')
    await page.getByLabel('Token').fill('mp-token')
    await shot(page, 'micropub-setup')
    await test.click()
    await see(about, 'Ana bakes')
    await page.close()
    mp().says = 'header'
    await connectMicropub(c)
    expect(JSON.stringify(await c.ok('channels.list'))).not.toContain('mp-token')
  })

  test('a short post is a note there, a longer one has a title', async () => {
    const note = await publish('The oven is **hot**.\n\nCome by!')
    expect(mp().posts[0]).toMatchObject({ content: ['The oven is **hot**.\n\nCome by!'] })
    expect(mp().posts[0].name).toBeUndefined()
    expect(note.targets[0].remoteUrl).toBe(mp().posts[0].url[0])
    await publish('Slow rye\n\n## You need\n\nFlour\nand time\n\n#Bread #Rye')
    expect(mp().posts[0]).toMatchObject({
      name: ['Slow rye'],
      content: ['## You need\n\nFlour  \nand time'],
      category: ['Bread', 'Rye'],
    })
    // The address takes posts for another blog of hers too.
    expect(mp().to).toEqual(['https://micro.example/', 'https://micro.example/'])
  })

  test('photos go with it, and stay when the words change', async () => {
    const media = [await uploadPng(c, 'a.png', 'A [big] loaf'), await uploadPng(c, 'b.png', '')]
    const { id } = await publish('Our oven\n\nIs hot', { media })
    const [there] = mp().posts
    // Sent at the same time, so either may have come first.
    const [a, b] = there.content[0].match(/https:[^)]+/g)!
    expect(new Set([a, b])).toEqual(new Set(mp().files))
    expect(there.content).toEqual([`![A  big  loaf](${a})\n\nIs hot\n\n![](${b})`])
    const was = there.url[0]
    await c.ok('posts.reword', {
      id,
      channels: ['micropub'],
      text: 'Our stove\n\nIs warm\n\n#stove',
    })
    expect(there).toMatchObject({
      name: ['Our stove'],
      content: [`![A  big  loaf](${a})\n\nIs warm\n\n![](${b})`],
      category: ['stove'],
    })
    // Its new title gave it a new address.
    const [now] = (await c.ok('posts.get', { id })).targets
    expect(now.remoteUrl).toBe(there.url[0])
    expect(now.remoteUrl).not.toBe(was)
    await c.ok('posts.remove', { id })
    await until(async () => !mp().posts.includes(there))
  })

  test('words that change keep the pictures you linked, and can get a title', async () => {
    const soup = '![soup](https://pics.example/soup.png)'
    const { id } = await publish(`Soup today.\n\n${soup}`)
    const [there] = mp().posts
    expect(there.name).toBeUndefined()
    const reword = (text: string) => c.ok('posts.reword', { id, channels: ['micropub'], text })
    await reword(`Menu\n\nStew today.\n\n${soup}`)
    expect(there).toMatchObject({ name: ['Menu'], content: [`Stew today.\n\n${soup}`] })
    // Deleted on the blog already: nothing is left to do there.
    mp().posts.splice(mp().posts.indexOf(there), 1)
    await c.ok('posts.remove', { id })
    await until(async () => !(await c.ok<any[]>('posts.list', { q: 'Stew' })).length)
  })

  test('a post whose answer was lost is found there, not published twice', async () => {
    const lose = () =>
      (up.fail['micro.example/micropub'] = { method: 'POST', status: 502, body: '', done: true })
    lose()
    const note = await publish('Only once.')
    expect(mp().posts.filter((x) => x.content[0] === 'Only once.')).toHaveLength(1)
    expect(note.targets[0].remoteUrl).toBe(mp().posts[0].url[0])
    lose()
    const rolls = await publish('Our rolls\n\nAre warm', { media: [await uploadPng(c)] })
    expect(mp().posts.filter((x) => x.name?.[0] === 'Our rolls')).toHaveLength(1)
    expect(rolls.targets[0].remoteUrl).toBe(mp().posts[0].url[0])
    // Last year's with the same title is not taken for one that never came.
    const lastYear = [new Date(Date.now() - 365 * 86_400_000).toISOString()]
    for (const x of mp().posts) x.published = lastYear
    mp().posts.push({
      name: ['Christmas hours'],
      content: ['Closed.'],
      url: ['https://micro.example/last-year'],
      published: lastYear,
    })
    lose()
    Object.assign(up.fail['micro.example/micropub'], { done: false })
    const hours = await publish('Christmas hours\n\nOpen until noon')
    expect(hours.targets[0].remoteUrl).toBe(mp().posts[0].url[0])
    expect(mp().posts[0].content).toEqual(['Open until noon'])
    mp().posts.pop()
    // A blog that does not tell what is there: you are asked to look.
    mp().lists = false
    lose()
    const more = { channels: ['micropub'], text: 'Once more', action: 'now' }
    const { id } = await c.ok('posts.save', more)
    const post = await until(async () => {
      const db = serverDb(s)
      db.run("UPDATE jobs SET run_at = ? WHERE status = 'pending' AND kind = 'post.publish'", [
        Date.now(),
      ])
      db.run('UPDATE post_targets SET retry_at = NULL')
      db.close()
      const now = await c.ok('posts.get', { id })
      return now.status === 'failed' && now
    })
    expect(post.targets[0].error).toContain('Not sure Micropub got the post.')
    expect(mp().posts.filter((x) => x.content[0] === 'Once more')).toHaveLength(1)
    mp().lists = true
    await c.ok('posts.remove', { id })
  })

  test('shows as your blog will, and what you wrote there comes in', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await login(page, 'write', 'Sofa')
    const draft = (text: string) =>
      c.ok('posts.save', { channels: ['micropub'], text, action: 'draft' })
    const pv = page.locator('.pv-article')
    await page.goto(`${s.base}?post=${(await draft('The oven is hot.\n\nCome by!')).id}`)
    await see(pv, 'The oven is hot.')
    expect(await pv.locator('.pv-article-title').count()).toBe(0)
    await page.goto(`${s.base}?post=${(await draft('Slow rye\n\n- Flour')).id}`)
    await see(pv.locator('.pv-article-title'), 'Slow rye')
    await see(pv.locator('li'), 'Flour')
    await shot(page, 'micropub-preview')
    await page.close()
    mp().posts.unshift({
      name: ['By hand'],
      content: ['Typed there.\n\n![x](https://micro.example/files/x.png)'],
      url: ['https://micro.example/by-hand'],
      published: [new Date().toISOString()],
    })
    const at = [new Date().toISOString()]
    mp().posts.push({
      url: ['https://micro.example/gone'],
      published: at,
      deleted: at,
      content: [],
    } as any)
    const before = await c.ok<any[]>('posts.list', {})
    await c.ok('posts.bringIn', { channel: 'micropub' })
    expect(await c.ok<any[]>('posts.list', {})).toHaveLength(before.length + 1)
    const [mine] = await c.ok<any[]>('posts.list', { q: 'By hand' })
    expect(mine.text).toBe('By hand\n\nTyped there.')
  })
})
