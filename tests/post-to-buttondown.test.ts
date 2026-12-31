// Buttondown: a post also goes out as an email, to the subscribers of the person's newsletter there.
import { beforeAll, describe, expect, test } from 'bun:test'

import { browser, login, openBrowser, s, see, shot, track, up } from './browser'
import { type Client, serverDb, signIn, until, uploadPng, waitForPost } from './harness'

openBrowser()

const emails = () => up.state.bd.emails
let c: Client
beforeAll(async () => {
  c = await signIn(s, 'full', 'Laptop')
  await c.ok('settings.finishSetup')
})
const publish = async (text: string, more: object = {}, status = 'published') => {
  const { id } = await c.ok('posts.save', {
    channels: ['buttondown'],
    text,
    action: 'now',
    ...more,
  })
  return waitForPost(c, id, status)
}
/** Has every job that waits run now. */
const hurry = (kind: string) => {
  const db = serverDb(s)
  const sql = "UPDATE jobs SET run_at = ? WHERE status = 'pending' AND kind LIKE ?"
  db.run(sql, [Date.now(), kind])
  db.close()
}

describe('Buttondown', () => {
  test('connects the newsletter of an API key', async () => {
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await login(page, 'full', 'Desk')
    await page.goto(`${s.base}settings/channels`)
    await page.getByRole('button', { name: 'Buttondown', exact: true }).click()
    const about = page.locator('.chan-detail')
    const test = page.getByRole('button', { name: /^(Save and test|Test connection)$/ })
    await page.getByLabel('API key').fill('not-this')
    await test.click()
    await see(about, 'Buttondown does not know this API key.')
    await page.getByLabel('API key').fill('bd-key')
    await test.click()
    await see(about, 'Connected as Bread letter (breads)')
    await shot(page, 'buttondown-setup')
    expect(JSON.stringify(await c.ok('channels.list'))).not.toContain('bd-key')
    await page.close()
  })

  test('a post is emailed with its subject, photos, buttons and links', async () => {
    const photo = await uploadPng(c, 'loaf.png')
    const post = await publish(
      [
        '# Rye **bread** {{ now }}',
        'Slow is *good*, {% if you %}: [how](https://a.example/how?x=1&y=2)',
        '- flour\n- water',
        '[[Order now]](https://a.example/order)',
        '#bread #baking',
      ].join('\n\n'),
      {
        media: [{ id: photo.id, alt: 'A "loaf"' }],
        original: 'https://a.example/rye',
      },
    )
    const [sent] = emails()
    expect(sent).toMatchObject({
      status: 'about_to_send',
      subject: "Rye bread {{ '{{' }} now }}",
      image: expect.stringMatching(/^https:\/\/assets\.buttondown\.email\/loaf\.\w+$/),
      canonical_url: 'https://a.example/rye',
    })
    expect(sent.body.split(/\n+(?!<\/ul|<li)/)).toEqual([
      `<!-- buttondown-editor-mode: fancy --><p><img src="${sent.image}" alt="A &quot;loaf&quot;"></p>`,
      `<p>Slow is <em>good</em>, {{ '{%' }} if you %}: <a href="https://a.example/how?x=1&amp;y=2">how</a></p>`,
      '<ul><li>flour</li>\n<li>water</li>\n</ul>',
      expect.stringMatching(
        /^<p><a style="[^"]+" href="https:\/\/a\.example\/order">Order now<\/a><\/p>$/,
      ),
    ])
    expect(post.targets[0].remoteUrl).toBe(sent.absolute_url)
  })

  test('a new post says that it goes to everyone who subscribed', async () => {
    const draft = { channels: ['buttondown'], text: 'Not yet\n\nWait.\n\n#bread', action: 'draft' }
    const { id } = await c.ok('posts.save', draft)
    const page = track(await browser.newPage({ viewport: { width: 1280, height: 1000 } }))
    await login(page, 'full', 'Desk')
    await page.goto(`${s.base}?post=${id}`)
    await see(
      page.getByRole('dialog'),
      'Goes to everyone on Bread letter by email, which cannot be taken back.',
    )
    await see(page.locator('.pv-article'), 'Wait.')
    expect(await page.locator('.pv-article').innerText()).not.toContain('Tags')
    await shot(page, 'buttondown-draft')
    await page.close()
  })

  /** Sends one whose answer gets lost, and lets it try again until it is out. What is there of it. */
  const lost = async (text: string, done: boolean) => {
    up.fail['/v1/emails/'] = { status: 504, body: '', method: 'PATCH', done }
    const { id } = await c.ok('posts.save', { channels: ['buttondown'], text, action: 'now' })
    await until(async () => up.fail['/v1/emails/'].times === 0)
    // One with the same subject that is not this post.
    const at = new Date().toISOString()
    emails().unshift({ id: `by-hand-${text}`, status: 'sent', creation_date: at, publish_date: at })
    await until(async () => {
      hurry('post%')
      return (await c.ok('posts.get', { id })).status === 'published'
    })
    return emails().flatMap((x) => (x.subject === text ? x.status : []))
  }
  test('an email whose answer was lost is not sent twice', async () => {
    expect(await lost('Lost loaf', true)).toEqual(['about_to_send'])
    // This one was never sent.
    expect(await lost('Late loaf', false)).toEqual(['about_to_send', 'draft'])
  })

  test('an email that Buttondown refuses leaves no draft there', async () => {
    const body = { code: 'permission_denied', detail: 'This key may not send emails.' }
    up.fail['/v1/emails/'] = { status: 403, body, method: 'PATCH' }
    const post = await publish('Not allowed', {}, 'failed')
    expect(post.targets[0].error).toContain('This key may not send emails.')
    expect(emails().some((x) => x.subject === 'Not allowed')).toBe(false)
  })

  test('you are told when the email reached nobody, or was stopped', async () => {
    for (const [change, said] of [
      [{ status: 'sent', analytics: { recipients: 0 } }, 'The email went to nobody'],
      [
        { status: 'paused' },
        'Buttondown did not send the email to everyone. It says there: paused.',
      ],
    ] as const) {
      const post = await publish(`Then it is ${change.status}`)
      Object.assign(emails()[0], change)
      hurry('post.stays')
      await until(async () =>
        JSON.stringify(await c.ok('posts.get', { id: post.id })).includes(said),
      )
      emails().shift()
    }
  })

  test('opened emails, followed links and subscribers are counted', async () => {
    const post = await publish('Count me')
    emails()[0].analytics = { recipients: 40, opens: 12, clicks: 4, replies: 2, comments: 1 }
    const db = serverDb(s)
    db.run('UPDATE metrics SET fetched_at = 0')
    db.close()
    await until(async () => {
      const { each, followers } = await c.ok('analytics.report', { days: 7, all: true })
      const it = each.find((x: any) => x.postId === post.id)
      return (
        it?.impressions === 12 && it.clicks === 4 && it.replies === 3 && followers[0]?.count === 40
      )
    })
  })

  test('emails written in Buttondown can be counted too', async () => {
    const at = new Date(Date.now() - 86_400_000).toISOString()
    const one = { status: 'sent', creation_date: at, publish_date: at, archival_mode: 'enabled' }
    const many = Array.from({ length: 100 }, (_, i) => ({
      ...one,
      id: `m${i}`,
      subject: `No. ${i}`,
    }))
    emails().push(
      ...many,
      { ...one, id: 'h1', subject: 'By hand', absolute_url: 'https://buttondown.com/breads/h1/' },
      { ...one, id: 'h2', subject: 'Not sent', status: 'draft', publish_date: null },
    )
    await c.ok('posts.bringIn', { channel: 'buttondown' })
    const all = await c.ok('posts.list', { status: ['published'] })
    const found = (text: string) => all.find((p: any) => p.text === text)
    expect(found('By hand').targets[0].remoteUrl).toBe('https://buttondown.com/breads/h1/')
    expect(found('Not sent')).toBeUndefined()
  })

  test('an email cannot be taken back, and has no page to link to without an archive', async () => {
    up.state.bd.archive = 'disabled'
    expect((await c.ok('channels.test', { id: 'buttondown' })).ok).toBe(true)
    const post = await publish('Only by email')
    expect(post.targets[0].remoteUrl).toBeNull()
    await c.ok('posts.remove', { id: post.id })
    await until(async () =>
      JSON.stringify(await c.call('posts.get', { id: post.id })).includes(
        'An email cannot be taken back.',
      ),
    )
  })
})
