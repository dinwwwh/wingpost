// Places Wingpost cannot post to (TikTok, Pinterest...): it reminds you, and you post it there.
import { beforeAll, describe, expect, test } from 'bun:test'

import { browser, gone, login, openBrowser, s, see, shot, track, up } from './browser'
import {
  type Client,
  connectAll,
  mcpClient,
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
  await connectAll(c)
  await c.ok('settings.finishSetup')
})
async function connect(name: string) {
  const { id } = await c.ok('channels.add', { platform: 'reminder' })
  await c.ok('channels.saveKeys', { id, keys: { name } })
  return { id, ...(await c.ok('channels.test', { id })) }
}
const send = async (post: object) => {
  const p = await c.ok('posts.save', { action: 'now', ...post })
  return waitForPost(c, p.id, 'published')
}
const waiting = async () => (await c.ok('state')).waiting
const ntfy = () =>
  up
    .find((x) => x.path === '/mine')
    .map((x) => (typeof x.body === 'string' ? x.body : new TextDecoder().decode(x.body)))

describe('a place apps cannot post to', () => {
  test('it is added by its name, and shows under it', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await login(page, 'full', 'Desk')
    await page.goto(`${s.base}settings/channels`)
    await page.getByRole('button', { name: 'Add account' }).click()
    await page.getByRole('button', { name: 'Reminder', exact: true }).click()
    await page.getByLabel('Where you post').fill('  TikTok ')
    await shot(page, 'by-hand-setup')
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await see(page.locator('.cd-title').first(), 'TikTok')
    await see(page.locator('.chan-detail'), 'Connected')
    const chan = (await c.ok('state')).channels.find((x: any) => x.platform === 'reminder')
    expect(chan).toMatchObject({ id: 'reminder', name: 'TikTok', status: 'ok' })
    // Another place has its own name; the same one twice is refused.
    expect((await connect('Pinterest')).ok).toBe(true)
    expect((await connect('tiktok')).error).toBe(
      'TikTok is already there. Give this one another name.',
    )
    await c.ok('channels.remove', { id: 'reminder-3' })
    expect((await connect(' ')).ok).toBeFalsy()
    await c.ok('channels.remove', { id: 'reminder-3' })
    await page.close()
  })

  test('Publish now says where the post goes by itself, and where you post it', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await login(page, 'write', 'Now')
    await page.getByRole('button', { name: 'New post', exact: true }).click()
    await page.getByLabel('Post text').fill('Fresh rolls')
    await page.getByRole('button', { name: 'Publish now' }).click()
    const said = 'on X, Facebook, and Bluesky. Post it yourself on TikTok and Pinterest'
    await see(page.locator('.toast'), `Publishing now ${said}`)
    await page.locator('.toast').getByRole('button', { name: 'Undo' }).click()
    await see(page.locator('.toast'), 'Not published')
    await page.close()
    const [draft] = await c.ok('posts.list', { status: ['draft'] })
    await c.ok('posts.remove', { id: draft.id })
  })

  test('when a post is due you are told, share it from your phone, and say it is posted', async () => {
    await c.ok('push.saveHook', { url: 'https://ntfy.push.example/mine' })
    const photo = await uploadPng(c)
    const p = await send({
      channels: ['x', 'reminder'],
      text: 'Fresh bread',
      thread: ['Until noon'],
      media: [{ id: photo.id }],
    })
    // The other channels got it as usual.
    expect(p.targets.find((t: any) => t.channelId === 'x').remoteId).toBeTruthy()
    await until(async () => ntfy().some((x) => x.includes('Time to post on TikTok')))
    expect(ntfy().at(-1)).toContain(`?post=${p.id}`)
    expect(await waiting()).toEqual([
      { id: p.id, channelId: 'reminder', text: 'Fresh bread', name: 'TikTok' },
    ])
    // Missed: said once more an hour later.
    const anHourLater = () =>
      serverDb(s).run(
        "UPDATE jobs SET run_at = 0 WHERE kind = 'by-hand.again' AND status = 'pending'",
      ).changes
    expect(anHourLater()).toBe(1)
    await until(async () => ntfy().some((x) => x.includes('Still to post on TikTok')))
    expect(anHourLater()).toBe(0)

    const page = track(
      await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true }),
    )
    // As a phone's browser has it.
    await page.addInitScript(() => {
      const w = window as any
      Object.defineProperty(navigator, 'canShare', { value: () => true })
      Object.defineProperty(navigator, 'share', {
        value: async (x: any) => {
          w.shared = { files: x.files.map((f: File) => [f.name, f.type, f.size > 0]), text: x.text }
        },
      })
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: async (t: string) => void (w.copied = t) },
      })
    })
    await login(page, 'write', 'Phone')
    await page.goto(`${s.base}queue?filter=published`)
    await see(page.locator('.qrow').first(), 'For you to post')
    await shot(page, 'by-hand-queue')
    await page.getByRole('button', { name: 'Open', exact: true }).click()
    const box = page.getByRole('region', { name: 'Post this on TikTok' })
    await see(box.getByRole('link'), 'Save photo')
    const dialog = page.getByRole('dialog')
    await see(dialog.getByRole('heading', { name: 'Published post' }))
    await see(dialog.locator('.ps'), 'For you to post')
    await shot(page, 'by-hand')
    // No time now: told once more, a day later.
    const told = ntfy().length
    for (const _ of [1, 2]) {
      await box.getByRole('button', { name: 'Remind me tomorrow' }).click()
      await see(page.locator('.toast'), 'You will be reminded at this time tomorrow')
    }
    const due = serverDb(s)
      .query(
        "SELECT round((run_at - updated_at) / 1000.0) AS wait FROM jobs WHERE kind = 'by-hand.again' AND status = 'pending'",
      )
      .all()
    expect(due).toEqual([{ wait: 24 * 3600 }])
    expect((await c.ok('audit.list', { action: 'post.by-hand' }))[0].summary).toBe(
      'Put off posting “Fresh bread” on TikTok until tomorrow',
    )
    // Not where it goes by itself.
    expect(await c.err('posts.tomorrow', { id: p.id, channel: 'x' })).toContain('does not wait')
    expect(await c.err('posts.skip', { id: p.id, channel: 'x' })).toContain('does not wait')
    expect(anHourLater()).toBe(1)
    await until(async () => ntfy().length > told)
    expect(ntfy().at(-1)).toContain('Still to post on TikTok')
    await box.getByRole('button', { name: 'Share' }).click()
    const got = await until(() => page.evaluate(() => (window as any).shared))
    expect(got).toEqual({ files: [[photo.name, 'image/png', true]] })
    expect(await page.evaluate(() => (window as any).copied)).toBe('Fresh bread\n\nUntil noon')

    await box.getByRole('button', { name: 'I posted it' }).click()
    await box.waitFor({ state: 'detached' })
    await see(dialog.locator('.ps'), 'Published')
    expect(await waiting()).toEqual([])
    const [log] = await c.ok<any[]>('audit.list', { action: 'post.by-hand' })
    expect(log.message ?? log.summary ?? JSON.stringify(log)).toContain(
      'Posted “Fresh bread” on TikTok by hand',
    )
    // Its link there: only the person knows it.
    await dialog.getByRole('button', { name: 'Add its link on TikTok' }).click()
    const link = dialog.getByLabel('Link of the post on TikTok')
    await link.fill('https://www.tiktok.com/@bun/video/1')
    await shot(page, 'by-hand-link')
    await link.press('Enter')
    const open = dialog.getByRole('link', { name: 'Open on TikTok' })
    await see(open)
    expect(await open.getAttribute('href')).toBe('https://www.tiktok.com/@bun/video/1')
    // One pasted wrong can be changed.
    await dialog.getByRole('button', { name: 'Change its link on TikTok' }).click()
    await link.fill('https://www.tiktok.com/@bun/video/2')
    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
    await see(dialog.locator('a[href$="video/2"]'))
    const set = (url: string, id = p.id) => c.err('posts.setLink', { id, channel: 'reminder', url })
    expect(await set('javascript:alert(1)')).toContain('Paste the whole link')
    expect(await set('https://a.example/', 'nothing')).toContain('takes no link')
    expect((await c.ok('audit.list', { action: 'post.by-hand' }))[0].summary).toBe(
      'Added the link of “Fresh bread” on TikTok',
    )
    // Said once only.
    const again = await c.call('posts.posted', { id: p.id, channel: 'reminder' })
    expect(again.error?.message).toBe('This post does not wait for you there any more.')
    await page.close()
  })

  test('it is told and shown with the words and photos made for that place', async () => {
    await c.ok('push.saveHook', { url: 'https://ntfy.push.example/mine' })
    const [wide, tall] = [await uploadPng(c), await uploadPng(c)]
    const p = await send({
      channels: ['x', 'reminder'],
      text: 'New shoes, link in bio',
      thread: ['In three colours'],
      noThread: ['reminder'],
      overrides: { reminder: 'New shoes #fyp' },
      media: [{ id: wide.id, skip: ['reminder'] }, { id: tall.id }],
    })
    await until(async () => ntfy().at(-1)?.includes('New shoes #fyp'))
    expect((await waiting())[0].text).toBe('New shoes #fyp')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: async (t: string) => void ((window as any).copied = t) },
      })
    })
    await login(page, 'full', 'Desk')
    await page.goto(`${s.base}?post=${p.id}`)
    const box = page.getByRole('region', { name: 'Post this on TikTok' })
    await see(box.getByRole('link', { name: 'Save photo' }))
    expect(await box.getByRole('link').count()).toBe(1)
    expect(await box.getByRole('link').getAttribute('href')).toContain(tall.path)
    await box.getByRole('button', { name: 'Copy' }).click()
    await until(() => page.evaluate(() => (window as any).copied === 'New shoes #fyp'))
    await page.close()
    await c.ok('posts.posted', { id: p.id, channel: 'reminder' })
  })

  test('one for two places waits on each until you posted it there', async () => {
    const { id } = await send({ channels: ['reminder', 'reminder-2'], text: 'Rye, twice' })
    const left = async () => (await waiting()).map((w: any) => w.channelId)
    expect((await left()).toSorted()).toEqual(['reminder', 'reminder-2'])
    await c.ok('posts.posted', { id, channel: 'reminder' })
    expect(await left()).toEqual(['reminder-2'])
    await c.ok('posts.posted', { id, channel: 'reminder-2' })
    const url = 'https://www.tiktok.com/@bun/video/3'
    await c.ok('posts.setLink', { id, channel: 'reminder', url })
    const { targets } = await c.ok('posts.get', { id })
    expect(Object.fromEntries(targets.map((t: any) => [t.channelId, t.remoteUrl]))).toEqual({
      'reminder': url,
      'reminder-2': null,
    })
  })

  test('a mistake in it can still be corrected while it waits for you', async () => {
    const p = await send({ channels: ['x', 'reminder'], text: 'Fersh rolls' })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await login(page, 'write', 'Desk')
    await page.goto(`${s.base}?post=${p.id}`)
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: 'Edit text' }).click()
    const box = dialog.getByRole('textbox', { name: 'New text on TikTok' })
    expect(await box.inputValue()).toBe('Fersh rolls')
    await box.fill('Fresh rolls')
    await shot(page, 'by-hand-edit')
    await dialog.getByRole('button', { name: 'Change', exact: true }).click()
    await see(page.locator('.toast'), 'Text changed')
    expect((await waiting())[0].text).toBe('Fresh rolls')
    // What is out on X stays as it went out.
    const now = await c.ok('posts.get', { id: p.id })
    expect(now.overrides.x ?? now.text).toBe('Fersh rolls')
    await page.close()

    const { token } = await c.ok('tokens.create', { name: 'Helper', scope: 'write' })
    const args = { id: p.id, channels: ['reminder'], text: 'Fresh rolls, until noon' }
    const agent = mcpClient(s.base, token)
    await agent('tools/call', { name: 'edit_published_post', arguments: args })
    expect((await waiting())[0].text).toBe('Fresh rolls, until noon')
    // Posted, it is yours to change there.
    await c.ok('posts.posted', { id: p.id, channel: 'reminder' })
    expect((await c.ok('posts.reword', { ...args, text: 'Late' })).failed[0].error).toContain(
      'It was posted there by hand, so it can only be changed there.',
    )
  })

  test('you can skip it: with nowhere else to go, it is a draft again', async () => {
    const both = await send({ channels: ['x', 'reminder'], text: 'Only on X after all' })
    const alone = await send({ channels: ['reminder'], text: 'Not today' })
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await login(page, 'write', 'Desk')
    const dialog = page.getByRole('dialog')
    const skip = async (id: string, again: string) => {
      await page.goto(`${s.base}?post=${id}`)
      await dialog.getByRole('button', { name: 'Skip' }).click()
      const sure = dialog.getByRole('button', { name: again })
      await see(sure)
      await shot(page, 'by-hand-skip')
      await sure.click({ delay: 500 })
    }
    await skip(both.id, 'Click again to leave TikTok out')
    await see(page.locator('.toast'), 'Left out on TikTok')
    await see(dialog.locator('.ps'), 'Published')
    expect((await c.ok('posts.get', { id: both.id })).channels).toEqual(['x'])

    await skip(alone.id, 'It goes back to Drafts.')
    await see(dialog.getByRole('heading', { name: 'Edit draft' }))
    expect(await c.ok('posts.get', { id: alone.id })).toMatchObject({
      status: 'draft',
      text: 'Not today',
      scheduledAt: null,
      channels: ['reminder'],
    })
    expect(await waiting()).toEqual([])
    // The others stay as they are.
    expect((await c.ok('posts.get', { id: both.id })).targets[0].status).toBe('published')
    const again = await c.call('posts.skip', { id: both.id, channel: 'reminder' })
    expect(again.error?.message).toBe('This post does not wait for you there any more.')
    const [log] = await c.ok<any[]>('audit.list', { action: 'post.by-hand' })
    expect(log.summary).toBe('Did not post “Not today” on TikTok')
    await page.close()
    // Sent again, it waits again.
    const p = await c.ok('posts.get', { id: alone.id })
    await c.ok('posts.save', { ...p, media: [], action: 'now' })
    await until(async () => (await waiting()).length === 1)
    await c.ok('posts.posted', { id: alone.id, channel: 'reminder' })
  })

  test('deleting it asks you to delete it there only once you posted it', async () => {
    const p = await send({ channels: ['reminder'], text: 'Never posted' })
    expect(await c.ok('posts.remove', { id: p.id })).toEqual({ ok: true, deleted: true })
    expect(await waiting()).toEqual([])

    const q = await send({ channels: ['reminder'], text: 'Posted by me' })
    await c.ok('posts.posted', { id: q.id, channel: 'reminder' })
    await c.ok('posts.remove', { id: q.id })
    const tg = await until(async () => {
      const [t] = (await c.ok('posts.get', { id: q.id })).targets
      return t.takedown === 'manual' && t
    })
    expect(tg.error).toBe('You posted it there yourself, so delete it there too.')
    expect((await c.ok('posts.remove', { id: q.id, byHand: true })).deleted).toBe(true)
  })

  test('the activity log and an AI agent say that it waits for you', async () => {
    const p = await send({ channels: ['reminder', 'bluesky'], text: 'Say it right' })
    const lines = (await c.ok<any[]>('audit.list', {})).map((x) => JSON.stringify(x)).join('\n')
    expect(lines).toContain('“Say it right” is due on TikTok, for you to post')
    expect(lines).toContain('Published “Say it right” on Bluesky')
    expect(lines).not.toContain('Published “Say it right” on TikTok')
    const { token } = await c.ok('tokens.create', { name: 'Agent', scope: 'write' })
    const agent = mcpClient(s.base, token)
    const list = await agent('tools/call', { name: 'list_posts', arguments: { limit: 5 } })
    expect(JSON.stringify(list)).toContain('reminder: waits for the person to post it there')
    // Told that it is posted there, the agent says so for the person.
    const mark = () =>
      agent('tools/call', {
        name: 'mark_posted',
        arguments: { id: p.id, channel: 'reminder', url: 'https://www.tiktok.com/@bun/video/3' },
      })
    const { structuredContent } = (await mark()).body.result
    expect(structuredContent).toMatchObject({ id: p.id, status: 'published' })
    expect(structuredContent.links.reminder).toBe('https://www.tiktok.com/@bun/video/3')
    expect(structuredContent.notes).toBeUndefined()
    expect(await waiting()).not.toContainEqual(expect.objectContaining({ id: p.id }))
    const [line] = await c.ok('audit.list', {})
    expect(line).toMatchObject({
      actor: 'Token “Agent” (Write)',
      summary: 'Posted “Say it right” on TikTok by hand',
    })
    expect((await mark()).body.result.content[0].text).toBe(
      'This post does not wait for you there any more.',
    )
  })

  test('a note to yourself is never sent, and is there when it is time to post', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Desk')
    const { id } = await c.ok('posts.save', {
      channels: ['reminder', 'x'],
      text: 'Snow on the roof',
      action: 'draft',
    })
    // Nothing would tell anyone: this server has no device with notifications.
    await c.ok('push.removeHook')
    await page.goto(`${s.base}?post=${id}`)
    const dialog = page.getByRole('dialog')
    await see(
      dialog.getByText('Turn on notifications in Settings › Notifications', { exact: false }),
      'or nothing tells you when to post on TikTok.',
    )
    await dialog.getByRole('button', { name: 'More options' }).click()
    await dialog.getByRole('button', { name: 'Note to yourself' }).click()
    await dialog.getByRole('textbox', { name: 'Note to yourself' }).fill('Song: Let it Snow')
    await shot(page, 'by-hand-note')
    await dialog.getByRole('button', { name: 'Save draft' }).click()
    await gone(dialog)
    await until(async () => (await c.ok('posts.get', { id })).note === 'Song: Let it Snow')
    expect((await c.ok('posts.list', { q: 'let it snow' })).map((x: any) => x.id)).toEqual([id])

    const { token } = await c.ok('tokens.create', { name: 'Planner', scope: 'write' })
    const agent = mcpClient(s.base, token)
    const args = { id, note_to_person: 'Song: Winter' }
    const r = await agent('tools/call', { name: 'update_post', arguments: args })
    expect(JSON.stringify(r)).toContain('Song: Winter')
    await agent('tools/call', { name: 'publish_now', arguments: { id } })
    await waitForPost(c, id, 'published')
    expect(JSON.stringify(up.find((x) => x.path === '/2/tweets'))).not.toContain('Winter')
    await page.goto(`${s.base}?post=${id}`)
    await see(dialog.getByRole('region', { name: 'Post this on TikTok' }), 'Song: Winter')
    await shot(page, 'by-hand-note-due')
    await page.close()
    await c.ok('posts.posted', { id, channel: 'reminder' })
  })

  test('its first comment is there to copy, also when no other channel takes one', async () => {
    const { id } = await c.ok('posts.save', {
      channels: ['reminder'],
      text: 'New video',
      firstComment: 'The recipe: https://example.com/bread',
      action: 'now',
    })
    await waitForPost(c, id, 'published')
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 900 } }))
    await login(page, 'full', 'Desk')
    await page.goto(`${s.base}?post=${id}`)
    const due = page.getByRole('region', { name: 'Post this on TikTok' })
    await see(due, 'First comment: The recipe: https://example.com/bread')
    await due.getByRole('button', { name: 'Copy the comment' }).click()
    await see(due.getByRole('button', { name: 'Copied' }))
    await shot(page, 'by-hand-comment')
    await due.getByRole('button', { name: 'I posted it' }).click()
    await gone(due)
    await page.close()
  })

  test('a post that failed on another channel says Failed first, and still waits for you', async () => {
    up.fail['/2/tweets'] = { status: 403, body: { detail: 'Not allowed' } }
    const p = await c.ok('posts.save', { channels: ['reminder', 'x'], text: 'Half', action: 'now' })
    await waitForPost(c, p.id, 'failed')
    delete up.fail['/2/tweets']
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await login(page, 'full', 'Desk')
    await page.goto(`${s.base}?post=${p.id}`)
    const dialog = page.getByRole('dialog')
    await see(dialog.getByRole('region', { name: 'Post this on TikTok' }))
    await see(dialog.locator('.ps').last(), 'Failed')
    // Nothing is out yet, and trying again can be given up.
    expect(await dialog.textContent()).not.toContain('What is out')
    await see(dialog.getByRole('button', { name: 'Stop trying' }))
    await dialog.getByRole('button', { name: 'Delete' }).click()
    await see(dialog.getByRole('button', { name: 'Click again to delete' }))
    await shot(page, 'by-hand-failed')
    await dialog.getByRole('button', { name: 'Stop trying' }).click()
    await see(page.locator('.toast'), 'Marked as published')
    await page.close()
    const after = await c.ok('posts.get', { id: p.id })
    expect(after).toMatchObject({ status: 'published', channels: ['reminder'] })
    expect((await waiting()).length).toBe(1)
    await c.ok('posts.posted', { id: p.id, channel: 'reminder' })
  })

  test('removing the place ends what waits for you there', async () => {
    const { id } = await connect('Shorts')
    const p = await send({ channels: [id], text: 'No longer needed' })
    expect(await waiting()).toMatchObject([{ id: p.id, name: 'Shorts' }])
    await c.ok('channels.remove', { id })
    expect(await waiting()).toEqual([])
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await login(page, 'full', 'Desk')
    await page.goto(`${s.base}queue?filter=published`)
    await see(page.locator('main'), 'No longer needed')
    expect(await page.getByText('For you to post').count()).toBe(0)
    await page.close()
  })
})
