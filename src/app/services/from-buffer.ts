// The posts still to go out in Buffer, which has no file of them: its API gives them for a key.
import { errMsg, UserError } from '../../core/errors'
import type { Instance } from '../../core/instance'
import { platform } from '../platforms'
import { jsonOrThrow } from '../platforms/types'
import type { WaitingThere } from '../waiting-there'
import * as channels from './channels'

const ACCOUNTS = '{ account { organizations { id } } }'
const POSTS = `query ($org: OrganizationId!, $after: String) {
  posts(first: 50, after: $after, input: {
    organizationId: $org, filter: { status: [scheduled, draft, needs_approval] }
  }) {
    pageInfo { hasNextPage endCursor }
    edges { node {
      text dueAt channelService
      tags { name }
      assets { ...file }
      metadata {
        ... on FacebookPostMetadata { firstComment linkAttachment { url } }
        ... on InstagramPostMetadata { firstComment }
        ... on LinkedInPostMetadata { firstComment linkAttachment { url } }
        ... on BlueskyPostMetadata { linkAttachment { url } }
        ... on ThreadsPostMetadata { linkAttachment { url } }
        ... on ThreadedPostMetadata { thread { text assets { ...file } } }
      }
    } }
  }
}
fragment file on Asset { source ... on ImageAsset { image { altText } } }`

type Asset = { source?: string; image?: { altText?: string } }
type Node = {
  text: string
  dueAt: string | null
  channelService: string
  tags: { name: string }[]
  assets: Asset[]
  metadata: {
    firstComment?: string | null
    linkAttachment?: { url: string } | null
    thread?: { text: string; assets: Asset[] }[]
  } | null
}
type Page = {
  edges: { node: Node }[]
  pageInfo: { hasNextPage: boolean; endCursor: string | null }
}

/** More than anyone plans, so a list that never ends does. */
const MOST = 5000

const files = (assets: Asset[]) =>
  assets.flatMap((a) => (a.source ? { url: a.source, alt: a.image?.altText || null } : []))

/** The key of a channel that posts through Buffer. */
function savedKey(inst: Instance) {
  const on = channels.all(inst).find((r) => platform(r.platform).appOf === 'Buffer')
  const key = on && channels.ctxOf(inst, on).keys.apiKey?.trim()
  if (!key) throw new UserError('Paste your Buffer API key.')
  return key
}

/** Asked with a key that is used now and kept nowhere, or else with the one your channels use. */
export async function fromBuffer(inst: Instance, key = savedKey(inst)): Promise<WaitingThere[]> {
  const ask = async (query: string, variables = {}) => {
    const res = await inst.fetch('https://api.buffer.com', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    })
    if (res.status === 401)
      throw new Error('Buffer does not know this key. Copy it again, or make a new one there.')
    const got = await jsonOrThrow(res, 'Buffer')
    if (!got.data) throw new Error(`Buffer: ${got.errors?.[0]?.message ?? 'no answer'}`)
    return got.data
  }
  const all: Node[] = []
  try {
    for (const { id: org } of (await ask(ACCOUNTS)).account.organizations)
      for (let after: string | null = null; all.length < MOST;) {
        const { posts }: { posts: Page } = await ask(POSTS, { org, after })
        all.push(...posts.edges.map((e) => e.node))
        if (!posts.pageInfo.hasNextPage) break
        after = posts.pageInfo.endCursor
      }
  } catch (e) {
    throw new UserError(errMsg(e))
  }
  return all.map(({ metadata, ...p }) => {
    // Its link card may have a link that is not in the words.
    const link = metadata?.linkAttachment?.url
    const text = link && !p.text.includes(link) ? `${p.text}\n\n${link}`.trim() : p.text
    return {
      text,
      at: p.dueAt ? new Date(p.dueAt) : null,
      on: p.channelService,
      files: files(p.assets),
      labels: p.tags.map((t) => t.name),
      firstComment: metadata?.firstComment ?? null,
      // Its first one is the post itself.
      thread: (metadata?.thread ?? [])
        .slice(1)
        .map((t) => ({ text: t.text, files: files(t.assets) })),
    }
  })
}
