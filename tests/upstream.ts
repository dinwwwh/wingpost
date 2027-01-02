// Fake X, Facebook, Instagram, Threads, LinkedIn, YouTube, Bluesky, Mastodon, Telegram, Discord and Zernio APIs for end-to-end tests. The server under test sends every
// outbound request here (WINGPOST_UPSTREAM_OVERRIDE), with the real host in x-upstream-host.

import { type Event, finalizeEvent, verifyEvent } from 'nostr-tools/pure'

export type Seen = {
  at: number
  host: string
  /** The address the server connected to, when it differs from the host. */
  addr: string
  method: string
  path: string
  query: Record<string, string>
  headers: Record<string, string>
  body: any
}

/** A 1 px PNG. */
const png = () =>
  new Response(
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
      'base64',
    ),
    { headers: { 'content-type': 'image/png' } },
  )

/** Someone's private key on Nostr. */
export const nostrKey = (name: string) =>
  new Uint8Array(new Bun.CryptoHasher('sha256').update(name).digest())

/** The Instagram account linked to the Facebook Page 555. */
const IG_ON_PAGE = {
  id: '99',
  username: 'me.insta',
  name: 'Me on Instagram',
  profile_picture_url: 'https://files.example/avatars/instagram.jpg',
}

/** A page of Facebook comments, `after` being an offset, with `paging` while more remain. */
function fbComments(
  all: any[],
  stream: boolean,
  order: string | null | undefined,
  limit: number,
  after = 0,
) {
  const list = (order === 'reverse_chronological' ? [...all].toReversed() : all).filter(
    (c) => stream || !c.parent,
  )
  const end = after + limit
  return {
    data: list.slice(after, end),
    ...(end < list.length && {
      paging: {
        cursors: { after: String(end) },
        next: `https://graph.facebook.com/next?after=${end}`,
      },
    }),
  }
}

/** Graph's list of fields, such as `id,picture{url},comments.limit(5){text}`, by name. */
function fieldsOf(list: string) {
  const out: Record<string, string> = {}
  let depth = 0
  let field = ''
  for (const c of `${list},`) {
    if (c === ',' && !depth) {
      const [, name, more = ''] = field.match(/^(\w+)(.*)$/)!
      out[name] = more.match(/\{(.*)\}$/)?.[1] ?? ''
      field = ''
      continue
    }
    if ('({'.includes(c)) depth++
    if (')}'.includes(c)) depth--
    field += c
  }
  return out
}
function pick(v: any, fields: Record<string, string>): any {
  if (Array.isArray(v)) return v.map((x) => pick(x, fields))
  if (!v || typeof v !== 'object') return v
  if (v.data) return { ...v, data: pick(v.data, fields) }
  if (v.items) return { ...v, items: pick(v.items, fields) }
  return Object.fromEntries(
    Object.entries(v)
      .filter(([k]) => k === 'id' || k in fields)
      .map(([k, x]) => [k, fields[k] ? pick(x, fieldsOf(fields[k])) : x]),
  )
}
/** Like the real APIs, X, Meta and YouTube answer only the fields asked for. */
async function onlyAsked(req: Request, res: Response) {
  const q = new URL(req.url).searchParams
  const host = req.headers.get('x-upstream-host') ?? ''
  const x = host === 'api.x.com' && /\/(tweets|mentions)$/.test(new URL(req.url).pathname)
  const youtube = host === 'www.googleapis.com'
  const asked = x
    ? ['text', q.get('tweet.fields')].filter(Boolean).join()
    : q.get(youtube ? 'part' : 'fields')
  if (req.method !== 'GET' || !res.ok || !asked) return res
  if (!x && !youtube && !host.startsWith('graph.')) return res
  const all: any = await res.json()
  const fields = fieldsOf(asked)
  // Several at once from Meta, each under its id.
  const byId = host.startsWith('graph.') && q.has('ids')
  const some = byId
    ? Object.fromEntries(Object.entries(all).map(([id, one]) => [id, pick(one, fields)]))
    : pick(all, fields)
  return Response.json(some, { headers: res.headers })
}

/** A time as Meta writes it: whole seconds. */
const metaTime = (at = 0) => new Date(at).toISOString().replace(/\.\d+Z$/, '+0000')

/** Ghost's Admin API key at ghost.example. */
export const GHOST_KEY = `${'5a'.repeat(12)}:${'c3'.repeat(32)}`
const SONGS = [
  {
    audio_id: '1700001',
    title: 'Morning Paper',
    display_artist: 'The Inks',
    duration_in_ms: 183_000,
    download_url: 'https://files.example/song.wav',
  },
  {
    audio_id: '1700002',
    title: 'Slow Ferry',
    display_artist: 'Harbour',
    duration_in_ms: 65_400,
    download_url: null,
  },
]
/** A WAV file: a second of silence, 8,000 bytes. */
function silence() {
  const b = Buffer.alloc(44 + 8000, 128)
  b.write('RIFF', 0)
  b.writeUInt32LE(b.length - 8, 4)
  b.write('WAVEfmt ', 8)
  b.writeUInt32LE(16, 16)
  b.writeUInt16LE(1, 20)
  b.writeUInt16LE(1, 22)
  b.writeUInt32LE(8000, 24)
  b.writeUInt32LE(8000, 28)
  b.writeUInt16LE(1, 32)
  b.writeUInt16LE(8, 34)
  b.write('data', 36)
  b.writeUInt32LE(8000, 40)
  return b
}

/** What X would refuse of an article: only what its API description names, with ranges that fit. */
function wrongArticle(body: any, media: (id: string) => any): string | undefined {
  const { title, content_state: content, cover_media: cover, ...rest } = body ?? {}
  if (!title || !Array.isArray(content?.blocks) || !Array.isArray(content.entities))
    return 'title and content_state are needed'
  if (Object.keys(rest).length) return `unknown ${Object.keys(rest).join()}`
  const isPhoto = (m: any) =>
    m.media_category === 'tweet_image' && media(m.media_id)?.media_category === 'tweet_image'
  if (cover && !isPhoto(cover)) return 'bad cover_media'
  const kinds = new Map<number, string>()
  for (const { key, value } of content.entities) {
    if (typeof key !== 'string' || !['immutable', 'mutable'].includes(value.mutability))
      return 'bad entity'
    const { url, post_id, media_items, markdown } = value.data
    const fits: Record<string, boolean> = {
      link: /^https?:/.test(url),
      post: /^\d+$/.test(post_id),
      image: !!media_items?.every(isPhoto),
      markdown: !!markdown,
      divider: !Object.keys(value.data).length,
    }
    if (!fits[value.type]) return `bad ${value.type}`
    kinds.set(Number(key), value.type)
  }
  for (const {
    type,
    text,
    inline_style_ranges = [],
    entity_ranges = [],
    ...more
  } of content.blocks) {
    if (
      !/^(unstyled|header-one|header-two|(un)?ordered-list-item|blockquote|atomic)$/.test(type) ||
      Object.keys(more).length
    )
      return `bad block ${type}`
    for (const r of [...inline_style_ranges, ...entity_ranges])
      if (r.offset < 0 || r.length < 1 || r.offset + r.length > text.length) return 'bad range'
    if (inline_style_ranges.some((r: any) => !/^(bold|italic|strikethrough)$/.test(r.style)))
      return 'bad style'
    // Words can be a link; the rest stands alone.
    if (entity_ranges.some((r: any) => (kinds.get(r.key) === 'link') === (type === 'atomic')))
      return 'bad entity_ranges'
  }
}

export function startUpstream() {
  const seen: Seen[] = []
  // `lost: true` does the real work first, then hangs: the request went through but the answer is lost.
  const fail: Record<
    string,
    {
      status: number
      body: any
      times?: number
      headers?: Record<string, string>
      hangMs?: number
      /** With `lost`: answers once this settles, instead of after hangMs. */
      until?: Promise<unknown>
      lost?: boolean
      /** The call does its work all the same, then answers this error. */
      done?: boolean
      method?: string
      /** Only a request with this word in what it sends, such as the name of a GraphQL call. */
      asks?: string
      after?: number
    }
  > = {}
  const records = new Map<
    string,
    { uri: string; cid: string; value: any; indexedAt: string; editedAt?: string }
  >()
  const usedRefresh = new Set<string>()
  // Zernio uploads reserved, by id, until the file is put there.
  const zReserved = new Map<
    string,
    { name: string; type: string; done: boolean; completed?: boolean; expired?: boolean }
  >()
  // Zernio's answers to an upload or a delete, by idempotency key: the key sent again gets them back.
  const zAnswers = new Map<string, any>()
  // Bluesky videos sent, and how often each was asked about.
  const videoJobs = new Map<string, number>()
  // Bluesky access tokens: the newest one given out, and the ones expireBluesky() ran out.
  let blueskyAccess = 'acc'
  const expiredAccess = new Set<string>()
  let seq = 0
  const state = {
    bskyRecords: records,
    bskyNotifications: [] as any[],
    /** Posts of anyone, for a search by a word. */
    bskyPosts: [] as any[],
    /** Why Bluesky takes no videos from it, and what is wrong with one. */
    bskyNoVideo: '',
    bskyBadVideo: '',
    xMentions: [] as any[],
    /** X's tokens that work, and whose they are. */
    xAccess: new Map<string, string>(),
    xRefresh: new Map<string, string>(),
    blueskyPassword: 'app-pass-1234',
    xExpires: 7200, // seconds a new one lasts
    /** What a path answers, as it is: the posts already on an account. */
    listed: {} as Record<string, unknown>,
    /** What folders on Google Drive hold: of each file its id, its name and its type. */
    folders: {} as Record<string, string[][]>,
    /** What a flow of your own answers. */
    flow: '',
    /** What each account posted on X, newest first. */
    xPosts: [] as any[],
    /** The drafts of articles on X, by id, and the post of one that is out. */
    xArticles: new Map<string, any>(),
    /** X and Facebook do not list new posts yet. */
    behind: false,
    fbVideos: {} as Record<string, { post: string; checks: number }>,
    /** Page stories, by post id: the photo's id, or the video's and how many bytes came. */
    fbStories: {} as Record<
      string,
      { photo?: string; video?: string; bytes?: number; ai?: boolean; at?: number }
    >,
    /** What Facebook says of a video once it has looked at it. */
    fbVideoStatus: { video_status: 'ready' } as any,
    fbPosts: [] as any[], // newest first
    /** Telegram messages that are a photo or video. */
    tgFiles: new Set<number>(),
    /** Changes of posts already out: what each platform was sent. */
    /** Votes in every poll, an answer each. */
    pollVotes: [3, 1],
    edits: [] as { on: string; id: string; [field: string]: unknown }[],
    xPeople: { 7: { name: 'Xavier', username: 'xav' } } as Record<
      string,
      { name: string; username: string }
    >,
    /** Posts on the Page below that one, newest first, with their comments. */
    fbOlder: {} as Record<string, any[]>,
    fbComments: [] as any[], // oldest first
    /** The photos of the newest post on the Page, and what people said under each of them. */
    fbAlbum: {} as Record<string, any[]>,
    fbDeclined: [] as string[], // permissions the user unticked in the Facebook dialog
    fbPostTime: new Date().toISOString(),
    xMedia: {} as Record<string, any>,
    // How long each file takes on a line they share, one after the other.
    slowLineMs: 0,
    // What each Page photo shows.
    fbPhotos: {} as Record<string, string | undefined>,
    // Mastodon (server social.example, sign-in code good-code; work-code is a second account)
    mastoApp: undefined as any, // the app last made there
    followers: 1200, // of every account
    /** Followers online on Instagram at an hour of the day (UTC). None: it has fewer than 100. */
    online: null as null | ((hour: number) => number),
    /** What people searched for to find the business on Google, and how often (0: under 15). */
    searches: null as null | [string, number][],
    /** What they did, day by day. */
    business: (_from: string, _to: string): object[] => [],
    /** Who the followers are on Instagram and Threads. None: fewer than 100. */
    audience: null as null | Record<string, [string, number][]>,
    bskyLikes: 7, // of every post
    saves: 0, // of every post, where the platform counts them
    /** What Meta tells of how long a video is watched, by the name of the number. */
    igWatched: {} as Record<string, number>,
    fbWatched: 0,
    people: ['Ana', 'Anatole'], // found by any words
    mastoScopes: undefined as string[] | undefined, // what a sign-in gets; all it asks for if unset
    mastoKind: undefined as 'sharkey' | 'akkoma' | undefined, // a relative with ways of its own
    mastoNotifications: [] as any[], // newest first
    /** Public posts with a hashtag, newest first. */
    mastoTagged: {} as Record<string, any[]>,
    mastoMedia: {} as Record<string, any>,
    mastoStatuses: new Map<string, any>(), // by idempotency key
    bufferIdeas: [] as any[] | 'not allowed', // what is only thought of there
    bufferPosts: [] as any[], // what waits in Buffer (key buffer-key), 2 a page
    /** The channels there, each in the organization o1, and what was made on them through its API. */
    bufChannels: [
      ['bx', 'twitter', 'profile', 'me_x', 'Me on X', { subscriptionType: 'None' }],
      ['bx2', 'twitter', 'profile', 'second_x', 'Second', { subscriptionType: 'Premium' }],
      ['bfb', 'facebook', 'page', 'My Cafe', null],
      ['big', 'instagram', 'business', 'my.cafe', 'My Cafe'],
      ['bth', 'threads', 'profile', 'my.cafe', 'My Cafe'],
      ['bli', 'linkedin', 'page', 'my-cafe', 'My Cafe'],
      ['btt', 'tiktok', 'business', 'mycafe', 'My Cafe'],
      ['bpi', 'pinterest', 'business', 'mycafe', 'My Cafe'],
      ['bgo', 'googlebusiness', 'business', 'My Cafe', null],
      ['byt', 'youtube', 'channel', 'My Cafe', null],
      ['bsu', 'substack', 'profile', 'My Cafe', null],
      ['bms', 'mastodon', 'profile', 'me', null],
    ].map(([id, service, type, name, displayName, metadata = null]) => ({
      id,
      service,
      type,
      name,
      displayName,
      metadata,
      avatar: 'https://files.example/avatars/zernio.jpg',
      isDisconnected: false,
      isLocked: false,
      organizationId: 'o1',
    })) as any[],
    bufBoards: [
      { serviceId: '71', name: 'Coffee' },
      { serviceId: '72', name: 'Cakes' },
    ],
    bufPosts: [] as any[],
    bufUploads: [] as { id: string; name: string; type: string; size: number }[],
    /** How many times Buffer still says it sends a post. */
    bufBusy: 0,
    /** Why the network takes none. */
    bufRefused: undefined as string | undefined,
    bufComments: [] as any[], // comments and reviews there, newest first, 2 a page
    bufPlan: [
      'firstComment',
      'firstCommentLinkedin',
      'tagUsersInImages',
      'customVideoThumbnailInstagram',
    ],
    // Pixelfed (server pixels.example, sign-in code good-code)
    pixelApp: null as any,
    pixelMedia: {} as Record<string, any>,
    pixelPosts: [] as any[], // newest first, its account's and others'
    pixelNotifications: [] as any[], // newest first
    // Blogger (sign-in code blog-code; ana is `bl-ana`)
    bl: {
      /** Each token ends when the next is made. */
      tokens: 0,
      /** `author`: she may write there, but not see what waits. */
      blogs: [] as { id: string; name: string; url: string; author?: boolean }[],
      posts: [] as any[], // newest first
      trash: [] as any[],
      comments: [] as any[],
    },
    // Micropub (a blog at micro.example)
    mp: {
      token: 'mp-token',
      posts: [] as any[], // newest first, as it lists them
      files: [] as string[],
      /** What it takes with each request but the words: the blog, where it has several. */
      to: [] as (string | undefined)[],
      /** It says where it takes posts: in its page, a header, or not at all. */
      says: 'page' as 'page' | 'header' | 'nothing',
      /** Some blogs tell of one post only. */
      lists: true,
    },
    // Misskey (server misskey.example; the account is ana, `mk-ana`)
    mk: {
      /** What the person says when asked to let Wingpost in. */
      yes: true,
      /** What was asked for on the sign-in page. */
      asked: [] as string[],
      token: 'mk-token',
      maxText: 3000,
      silenced: false,
      movedTo: null as string | null,
      /** Everyone's notes, newest first. */
      notes: [] as any[],
      files: {} as Record<string, any>,
      /** Newest first. */
      notifications: [] as any[],
      /** What ana reacted to, and with what. */
      reactions: {} as Record<string, string>,
      pinned: [] as string[],
    },
    mastoOld: false, // a server before 4.3: no batch lookup of posts
    mastoMaxChars: 500, // characters per post the server allows
    mastoMaxFiles: 4, // and files
    xSubscription: 'None', // the X account's paid plan
    mastoMaxImage: undefined as number | undefined, // bytes per image, when the server says
    mastoMaxPixels: undefined as number | undefined, // and pixels
    // Threads (sign-in code good-code; containers and posts by id; replies by post id)
    thContainers: {} as Record<string, any>,
    thPosts: [] as { id: string; container: string; at?: number }[], // newest first
    thReplies: {} as Record<string, any[]>,
    /** What the Threads account is called now. */
    thName: 'me.threads',
    thNoInstagram: false, // no Instagram account is linked to the Threads profile
    thStory: 'SUCCESS', // what becomes of the story Instagram makes of a post
    thTokens: new Set(['th-long']),
    // Instagram (sign-in code good-code, app secret ig-secret; account 88, @me.insta)
    igContainers: {} as Record<string, any>,
    igStatus: {} as { status_code?: string; status?: string }, // what Instagram says of each
    igNoPoll: false, // the next Instagram posts (through Facebook) go out without their poll or comment prompt
    igIssue: undefined as string | undefined, // what the next Instagram posts go out without
    /** Uploads still say FINISHED once they are out, as many live ones do. */
    igStale: false,
    igPosts: [] as { id: string; container: string; at?: number }[], // newest first
    igComments: {} as Record<string, any[]>, // by post id, newest first, each with its replies
    igTokens: new Set(['ig-long']),
    /** Posts of others that tag account 99, and Page 555. */
    igTags: [] as Record<string, unknown>[],
    igInvitesMore: false,
    /** Who said yes to an invite of yours. */
    igJoined: [] as string[],
    /** Posts of others that wait for a yes as their collaborator. */
    igInvites: [] as {
      media_id: string
      media_owner_username: string
      caption?: string
      media_url?: string
    }[],
    fbTagged: [] as Record<string, unknown>[],
    tagsAPage: 50,
    // Instagram through Facebook (account 99 on Page 555): containers made, in order
    igFbContainers: [] as any[],
    /** Accounts that take no invites to share a post. */
    igNoInvites: [] as string[],
    /** Bytes that came for a video sent itself, by container. */
    igFbUploads: {} as Record<string, number>,
    /** Who can reply to posts on Bluesky. */
    bskyGates: [] as any[],
    /** Articles in the account (Leaflet shows them), by the key of their post. */
    /** Its blogs: on Leaflet, and elsewhere. */
    bskyBlogs: [] as { uri: string; cid: string; value: any }[],
    /** What an article that is too long for its record is kept as. */
    bskyPages: new Map<string, any>(),
    bskyArticles: new Map<string, { uri: string; cid: string; value: any }>(),
    bskyProfile: undefined as { cid: string; value: any } | undefined,
    /** What the account chose in Bluesky's own settings. */
    bskyPrefs: [] as any[],
    /** What Bluesky's moderators put on the account. */
    bskyLabels: [] as any[],
    /** And on each of its posts. */
    bskyPostLabels: [] as any[],
    /** The Facebook Page is hidden from everyone who does not manage it. */
    fbUnpublished: false,
    /** Where Page 555 is, once it has an address. */
    fbAddress: null as { city: string; latitude: number } | null,
    /** The Mastodon server's moderators limited the account. */
    mastoLimited: false,
    /** Where the Mastodon account moved. */
    mastoMoved: null as string | null,
    igFbPosts: [] as string[],
    /** The Business and Creator accounts it knows, by username: their ids. */
    igBrands: {} as Record<string, string>,
    /** Accounts of others to compare with, by their name, on every platform: [posts: days ago, its text, its likes]. */
    /** What Google gives of each sheet, by what follows `/d/` in its address. */
    sheets: {} as Record<string, string | Blob>,
    notion: (() => undefined) as (path: string, body: any) => object | undefined, // for notionKey
    notionKey: 'ntn_key',
    airtable: (() => undefined) as (path: string, fields?: object) => object | undefined, // for pat_key
    /** The web app in someone's Google Sheet: what it answers, and where that is fetched then. */
    script: (() => 'Sign in') as (body?: string, file?: string) => string,
    scriptSaid: '',
    trello: (() => undefined) as (path: string, body?: any) => object | undefined, // for a key and a token
    others: {} as Record<
      string,
      { id: string; followers: number; posts: [number, string, number][] }
    >,
    /** Posts on the Instagram profile that Wingpost did not make, by id (`older1`...). */
    igOlder: {} as Record<string, Record<string, unknown>>,
    // A Meta configuration: signing in with one gives this token's facts, and these accounts.
    metaToken: undefined as any,
    /** When Meta says a person's own data is closed to the app again (seconds). */
    metaDataEnds: undefined as number | undefined,
    metaShared: [] as string[], // shared with the app
    metaOwned: [] as string[], // in the business portfolio, which business_management may read
    // LinkedIn (sign-in code good-code, app secret li-secret)
    liVideoChecks: 0,
    liVideos: 0,
    liVideoGone: '', // a video LinkedIn no longer has
    // YouTube (sign-in code good-code, client secret g-secret)
    ytViewers: { country: [] as any[], people: [] as any[] },
    ytScope: 'https://www.googleapis.com/auth/youtube.force-ssl',
    /** PeerTube at tube.example, as PeerTube 9 answers. */
    pt: {
      code: '', // set: the account asks for this two-factor code
      token: 0, // counts sign-ins and renewals: only the newest works
      quota: -1,
      channels: [{ id: 2, name: 'ana_cooks', displayName: 'Ana cooks' }],
      videos: [] as any[], // newest first
      comments: [] as any[], // newest first
      uploads: [] as { about: any; size: number; got: number; done?: true }[],
      /** What a new video is, once uploaded. */
      made: { state: { id: 1, label: 'Published' }, blacklisted: false } as Record<string, any>,
      playlists: [] as { id: number; displayName: string; videos: string[] }[],
      /** Someone writes a comment, or an answer to one. */
      say(uuid: string, text: string, name: string, to: number | null = null) {
        const id = (this.comments[0]?.id ?? 99) + 1
        const comment = {
          id,
          text,
          threadId: this.comments.find((x) => x.id === to)?.threadId ?? id,
          inReplyToCommentId: to,
          // Never two at the same moment.
          createdAt: new Date(Date.now() + this.comments.length).toISOString(),
          heldForReview: false,
          video: { uuid, channel: this.videos.find((v) => v.uuid === uuid).channel },
          account: {
            name,
            displayName: name === 'ana' ? 'Ana' : name,
            host: 'tube.example',
            url: `https://tube.example/accounts/${name}`,
          },
        }
        this.comments.unshift(comment)
        return comment
      },
    },
    /** WordPress at blog.example, as WordPress 7.2 answers. */
    wp: {
      /** Nobody is signed in any more. */
      out: false,
      /** No pretty links: its API is at /index.php?rest_route=/. */
      plain: false,
      /** What the person may do there. */
      can: {
        publish_posts: true,
        upload_files: true,
        moderate_comments: true,
        view_stats: true,
      } as Record<string, boolean>,
      posts: [] as any[], // newest first
      comments: [] as any[], // newest first
      media: [] as any[],
      tags: ['bread'],
      /** A reader comments on a post, or on a comment. The site holds it until it is approved. */
      say(post: number, text: string, name: string, parent = 0, status = 'hold') {
        const at = new Date(Date.now() + this.comments.length * 1000).toISOString().slice(0, 19)
        const one = {
          id: 1 + (this.comments[0]?.id ?? 0),
          post,
          parent,
          status,
          type: 'comment',
          author: name === 'ana' ? 2 : 0,
          author_name: name,
          date_gmt: at,
          link: `https://blog.example/?p=${post}#comment`,
          content: { rendered: `<p>${text}</p>\n` },
        }
        this.comments.unshift(one)
        return one
      },
    },
    /** Ghost at ghost.example, as Ghost 6.85 answers. */
    gh: {
      posts: [] as any[], // newest first
      comments: [] as any[], // newest first
      members: [] as any[],
      files: [] as { to: string; file: string }[],
      /** An older one: integrations cannot read comments. */
      old: false,
      /** Whether it can send newsletters, and what becomes of an email. */
      mail: '' as '' | 'config' | 'settings',
      email: { status: 'submitted' } as { status: string; error?: string },
      say(post: any, member: any, html: string, parent_id: string | null = null) {
        const id = `c${this.comments.length + 1}`
        const created_at = new Date(Date.now() + this.comments.length * 1000).toISOString()
        const one = { id, post, member, html, parent_id, created_at, status: 'published' }
        this.comments.unshift(one)
        return one
      },
    },
    /** A listmonk server: its lists, and what it was told to send. */
    /** Buttondown: its emails, the newest first. */
    bd: { emails: [] as any[], archive: 'enabled' },
    /** Tumblr: the posts of two blogs, the newest first, and what happened on them. */
    tb: {
      posts: [] as any[],
      activity: [] as any[],
      /** Posts of anyone by their tag. */
      tagged: {} as Record<string, any[]>,
      /** How often it gave tokens: only the last ones are good. */
      given: 0,
      /** Someone answers a post, or writes about it. */
      say(post: string, name: string, text: string, type = 'reply') {
        const at = Math.floor(Date.now() / 1000)
        const words = type.startsWith('reply')
          ? { reply_text: text }
          : { added_text: text, post_id: '900' }
        const by = { from_tumblelog_name: name, target_root_post_id: post, timestamp: at }
        this.activity.unshift({ id: `act_${this.activity.length}`, type, ...by, ...words })
      },
    },
    // Matrix: @ana:mx.example (password mx-secret), whose server is at matrix.mx.example
    mx: {
      rooms: [{ id: '!news', name: 'Bread news', alias: '#news:mx.example', people: 4 }] as any[],
      events: [] as any[],
      pinned: [] as string[],
      signedIn: 0,
      /** It no longer knows what it was sent before. */
      forgets: false,
      /** Someone writes in the room, or reacts to a message there. */
      say(who: string, content: any, at = Date.now(), type = 'm.room.message') {
        const e = {
          type,
          event_id: `$e${++seq}`,
          room_id: '!news',
          sender: `@${who}:mx.example`,
          origin_server_ts: at,
          content: { ...(type === 'm.room.message' && { msgtype: 'm.text' }), ...content },
        }
        state.mx.events.push(e)
        return e.event_id
      },
    },
    lm: {
      lists: [{ id: 1, name: 'Bread letter', type: 'public', optin: 'double' }] as any[],
      campaigns: [] as any[], // newest first
      root: 'https://lists.example',
    },
    dev: {
      articles: [] as any[], // newest first
      comments: [] as any[],
      say(article: any, name: string, body_html: string, under?: any[]) {
        const created_at = new Date().toISOString()
        const id_code = `c${++seq}`
        const user = { name, username: name.toLowerCase() }
        const one = { id_code, created_at, body_html, user, children: [] as any[], on: article.id }
        ;(under ?? this.comments).push(one)
        article.comments_count++
        return one
      },
    },
    /** Nostr's relays: what each was sent, and those that are down, say no, or ask who you are. */
    nostr: {
      events: [] as (Event & { on: string })[],
      down: [] as string[],
      refuse: {} as Record<string, string>,
      private: [] as string[],
      /** Connections open now. */
      open: 0,
      /** How many events a relay gives at once. */
      most: 5000,
      /** What each note sent to a relay says, also when it is not kept. */
      told: [] as string[],
      /** Takes what it is sent, and is gone before it says so. */
      silent: false,
      files: [] as { sha: string; type: string; size: number }[],
      /** Someone with this name (their key is made of it) signs something. */
      say(name: string, kind: number, content: string, tags: string[][] = [], at = Date.now()) {
        const key = nostrKey(name)
        const event = { kind, content, tags, created_at: Math.floor(at / 1000) }
        const e = { ...finalizeEvent(event, key), on: 'relay.damus.io' }
        this.events.push(e)
        return e
      },
    },
    ytVideos: [] as any[], // newest first
    ytMade: 0,
    ytUploads: [] as { about: any; size: number; got: number; id?: string }[],
    ytStatus: { uploadStatus: 'processed' } as Record<string, string>,
    /** What Instagram and Facebook find in a video that belongs to someone else. */
    metaCopyright: undefined as object | undefined,
    /** YouTube shows its videos to adults only. */
    ytAdults: false,
    /** The countries a claim on its music leaves a video, or takes. */
    ytCountries: undefined as { allowed?: string[]; blocked?: string[] } | undefined,
    ytLong: 'allowed', // or 'eligible': no confirmed phone number
    ytWorking: 0, // looks at a new video until YouTube has worked on it
    ytThreads: [] as any[], // comments, newest first
    /** Its playlists, and the videos put on them. */
    ytPlaylists: [] as { id: string; title: string; videos: string[] }[],
    // Telegram (bot token 42:tg-secret, channels @mychannel and @second)
    tgAdmin: true, // the bot can post in the channels
    tgSilent: false, // members may not write in the group
    tgMoved: false, // the group has a new id
    tgTalk: '', // the discussion group of the channel: '' for none, or what the bot is in it
    tgLast: 0, // the number of the message sent last
    tgTopics: [] as number[], // the topics of the group
    tgTaken: false, // another app reads what the bot is told
    // Slack (bot token xoxb-sl-secret): the channels its app is in, what is there, and its files
    slChannels: [{ id: 'C1', name: 'bakery' }] as { id: string; name: string }[],
    slMessages: [] as any[],
    slFiles: {} as Record<string, any>,
    /** A LINE Official Account: what it sent, by the key each was sent with. */
    line: {
      sent: new Map<string, { id: string; messages: any[]; notificationDisabled: boolean }>(),
      /** What its plan allows in a month, what of it is used, and its friends. */
      quota: 200,
      used: 0,
      friends: 30,
      /** How many opened a message and its links, by its id. */
      seen: {} as Record<string, { uniqueImpression: number; uniqueClick: number | null }>,
    },
    viber: {
      webhook: undefined as string | undefined,
      admin: 'sa1=' as string | undefined,
      posts: [] as any[],
      opens: true, // the address it is given
    },
    zaloHeard: [] as any[], // what a Zalo bot has still to be told
    zaloGroups: ['g-bakery', 'g-family'], // the groups it is in
    zaloJoins: true,
    tgUpdates: [] as any[], // what the bot was told in the last day (added to a channel, say)
    tgCannotPin: false, // the bot has no right to
    tgOld: false, // the messages are too old for the bot to delete
    // Discord (webhook https://discord.com/api/webhooks/111/dc-secret)
    dcForum: false, // the webhook is in a forum channel: a message needs a thread
    // Facebook: 25 more Pages listed before ours (so they come on a second page of the list),
    // and Pages left unticked in the sign-in dialog.
    fbMorePages: false,
    fbUnticked: [] as string[],
    /** What the person may do on a Page, where it is not everything. */
    fbTasks: {} as Record<string, string[]>,
    // Zernio (API key sk_test, or sk_test2 made later): its accounts, posts, uploads and comments
    zAccounts: [
      { id: 'zx1', platform: 'twitter', username: 'me_x', displayName: 'Me on X' },
      { id: 'zx2', platform: 'twitter', username: 'second_x', displayName: 'Second on X' },
      { id: 'zl1', platform: 'linkedin', username: 'me-li', displayName: 'Me on LinkedIn' },
      { id: 'zi1', platform: 'instagram', username: 'me.insta', displayName: 'Me on Instagram' },
    ].map((a) => ({
      status: 'connected',
      needsReconnection: false,
      profilePicture: 'https://files.example/avatars/zernio.jpg',
      ...a,
    })) as any[],
    zPosts: [] as any[],
    /** The Instagram account is connected in Zernio without Facebook. */
    zInstagramLogin: false,
    /** The boards of the Pinterest account. */
    zBoards: ['Kitchen Ideas', 'Summer Bread'],
    /** TikTok has given the posts it took a link. */
    zNamed: false,
    /** TikTok never said that people can see it. */
    zUnconfirmed: false,
    /** How many times Zernio still says it works on a post. */
    zBusy: 0,
    /** How the next posts end on their network: published, or failed with this error. */
    /** An old plan without the Inbox. */
    zNoInbox: false,
    /** What the balance at Zernio has, that X is paid from. */
    zBalance: { spendableCents: 2000, enabled: true, awaitsFirstPayment: false },
    zFail: [] as { message: string; category: string }[],
    /** Why Zernio holds posts back, such as an account that is signed out. */
    zHold: '',
    /** Whom Instagram does not invite to share the next posts, and why. */
    zWarnings: [] as string[],
    /** How many of the next posts and comments the network does not confirm. */
    zUnsure: 0,
    /** How long new posts wait at Zernio. */
    zLater: 0,
    zDropped: [] as { username: string; reason: string }[],
    zUploads: [] as { size: number; type: string; name: string }[],
    /** Comments by the network's post id. */
    /** What a sign-in at X may do. */
    xScopes: 'tweet.read tweet.write users.read media.write offline.access tweet.moderate.write',
    zComments: {} as Record<string, any[]>,
    /** Zernio: what people say of a business on Google. */
    zReviews: [] as any[],
    /** Numbers by the network's post id; `pending` when Zernio has not read them yet. */
    zMetrics: {} as Record<string, any>,
    zJobs: {} as Record<string, any>,
    /** Deletes that end failed, from now on. */
    zJobFails: 0,
    /** The network cannot be read: the comments come back empty, with the account named as failed. */
    zUnread: false,
    /** X's numbers and replies are off there until turned on. */
    zOff: false,
    /** The links of the uploads reserved so far have run out. */
    expireZernioUploads() {
      for (const r of zReserved.values()) r.expired = true
    },
    /** The accounts' profile picture (a 1 px PNG when unset). */
    avatar: null as Blob | null,
    /** A second of silence. */
    song: silence(),
    /** What files.example answers for these paths: a blog's feed. */
    /** The tag of the newest Wingpost release. */
    release: null as string | null,
    feeds: {} as Record<string, string | Buffer<ArrayBuffer>>,
    /** Posts reposted: the network and the post's id. */
    reposts: new Set<string>(),
    pins: [] as string[],
    /** The picture of the page at files.example/hero, when set. */
    heroPicture: null as Blob | null,
  }

  const answer = async (req: Request): Promise<Response> => {
    const u = new URL(req.url)
    const host = req.headers.get('x-upstream-host') ?? u.host
    const ct = req.headers.get('content-type') ?? ''
    let body: any = null
    if (ct.includes('json')) body = await req.json().catch(() => null)
    else if (ct.includes('form-urlencoded'))
      body = Object.fromEntries(new URLSearchParams(await req.text()))
    else if (ct.includes('multipart/related')) body = await req.text()
    else if (ct.includes('multipart')) {
      const f = await req.formData()
      body = Object.fromEntries(
        [...f.entries()].map(([k, v]) => [
          k,
          // A video's cover, a Mastodon photo and what goes to X are kept whole, to look at.
          typeof v === 'string' ||
          k === 'thumbnail' ||
          k === 'thumb' ||
          k === 'cover' ||
          k === 'captions_file' ||
          u.pathname.startsWith('/dms-uploads/') ||
          u.pathname.startsWith('/2/media/') ||
          (u.pathname === '/api/v2/media' && (v as File).type.startsWith('image/'))
            ? v
            : `<file ${(v as File).name ?? 'blob'} ${(v as File).size}>`,
        ]),
      )
    } else if (req.method === 'POST' || req.method === 'PUT') {
      const b = new Uint8Array(await req.arrayBuffer())
      // Pushes, Bluesky photos and LinkedIn uploads are kept whole, to read what was sent.
      body =
        host.includes('push.example') ||
        u.pathname.endsWith('uploadBlob') ||
        u.pathname === '/upload' ||
        u.pathname.startsWith('/dms-uploads/')
          ? b
          : `<${b.byteLength} bytes>`
    }
    const entry: Seen = {
      at: Date.now(),
      host,
      addr: req.headers.get('x-upstream-addr') ?? host,
      method: req.method,
      path: u.pathname,
      query: Object.fromEntries(u.searchParams),
      headers: Object.fromEntries(req.headers),
      body,
    }
    seen.push(entry)

    // Instagram tells how long a reel was watched, and says no for anything else.
    const onlineFollowers = ({ searchParams: q }: URL) => {
      if (q.get('metric') !== 'online_followers') return null
      const day = 86400_000
      // It looks back one day unless asked, and the last two days are still empty.
      const [from, to] = ['since', 'until'].map((k) => Number(q.get(k) ?? 0) * 1000)
      const ends = Array.from({ length: from ? Math.floor((to - from) / day) : 1 }, (_, i) => i)
      const { online } = state
      const values = ends.toReversed().map((i) => ({
        end_time: new Date(Math.floor(Date.now() / day - i) * day + 8 * 3600_000)
          .toISOString()
          .replace('.000Z', '+0000'),
        value:
          i < 2 || !online
            ? {}
            : Object.fromEntries(Array.from({ length: 24 }, (_, h) => [h, online((h + 8) % 24)])),
      }))
      return { data: online ? [{ name: 'online_followers', period: 'lifetime', values }] : [] }
    }
    const whoFollows = ({ searchParams: q }: URL) => {
      if (q.get('metric') !== 'follower_demographics') return null
      const by = q.get('breakdown')!
      const results = state.audience?.[by]?.map(([x, value]) => ({ dimension_values: [x], value }))
      return {
        data: results ? [{ total_value: { breakdowns: [{ dimension_keys: [by], results }] } }] : [],
      }
    }
    const notWatched = ({ searchParams }: URL) =>
      searchParams.get('metric')?.includes('ig_reels') && !Object.keys(state.igWatched).length
        ? { error: { code: 100, message: '(#100) The value must be a valid insights metric' } }
        : null

    const key = `${host}${u.pathname}`
    // One used up no longer counts, so it never hides one set later for the same address.
    const f = Object.entries(fail).find(
      ([k, v]) =>
        key.includes(k) &&
        (!v.method || v.method === req.method) &&
        (!v.asks || JSON.stringify(body).includes(v.asks)) &&
        (!!v.after || (v.times ?? 1) > 0),
    )
    if (f && f[1].after)
      f[1].after-- // let this many through first
    else if (f && (f[1].times ?? 1) > 0) {
      f[1].times = (f[1].times ?? 1) - 1
      if (f[1].lost) {
        const real = await route()
        await (f[1].until ?? Bun.sleep(f[1].hangMs ?? 30_000))
        return real
      }
      if (f[1].hangMs) await Bun.sleep(f[1].hangMs)
      if (f[1].done) await route()
      const { body, status, headers } = f[1]
      // A string is a web page, as a proxy in front of an API may send.
      return typeof body === 'string'
        ? new Response(body, { status, headers: { 'content-type': 'text/html', ...headers } })
        : Response.json(body, { status, headers })
    }
    return route()

    async function route(): Promise<Response> {
      const json = (v: any, status = 200) => Response.json(v, { status })
      const p = u.pathname
      /** As many as were asked for. */
      const page = <T>(list: T[]) => list.slice(0, Number(u.searchParams.get('limit') ?? 25))
      /** What one of `state.others` posted, newest first. */
      const postsOf = (id: string) =>
        (Object.values(state.others).find((x) => x.id === id)?.posts ?? []).map(
          ([ago, text, likes]) => ({
            at: new Date(Date.now() - ago * 86_400_000).toISOString(),
            text,
            likes,
          }),
        )
      const listed = req.method === 'GET' && state.listed[p]
      // A file, as it is.
      if (listed instanceof Uint8Array) return new Response(Buffer.from(listed))
      if (listed) return json(u.searchParams.has('max_id') ? [] : listed)

      // Files shared from Google Drive and Dropbox
      // A sheet that is shared, its second tab, and one that is not.
      // A spreadsheet that is a file, on a site or in someone's Nextcloud.
      const sheet = state.sheets[host + p]
      if (sheet !== undefined) return new Response(sheet, { headers: { 'content-type': '' } })
      if (host === 'docs.google.com') {
        const text = state.sheets[`${p.split('/d/')[1]}${u.search}`]
        if (typeof text === 'string' && p.startsWith('/document/'))
          return new Response(text, {
            headers: u.search.includes('format=html')
              ? {
                  'content-type': 'text/html; charset=utf-8',
                  'content-disposition': 'attachment; filename="PlanMay.html"',
                }
              : { 'content-type': 'text/x-markdown; charset=utf-8' },
          })
        if (text === undefined)
          return new Response('<title>Sign in</title>', {
            headers: { 'content-type': 'text/html; charset=utf-8' },
          })
        const type =
          typeof text === 'string'
            ? 'text/csv; charset=utf-8'
            : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        const called = `attachment; filename="Plan2027.csv"; filename*=UTF-8''Plan%202027.csv`
        return new Response(text, {
          headers: { 'content-type': type, 'content-disposition': called },
        })
      }
      // A folder on Google Drive, as its page for other sites lists it.
      if (host === 'drive.google.com' && p === '/embeddedfolderview') {
        const id = u.searchParams.get('id')!
        const files =
          state.folders[id] ??
          (id === 'many'
            ? Array.from({ length: 21 }, (_, i) => [`many${i}`, `${i}.png`, 'image/png'])
            : [
                ['notes', 'Notes.pdf', 'application/pdf'],
                ['shared1', 'Photo 10.png', 'image/png'],
                ['shared4', 'Photo 2', 'image/png'],
              ])
        return new Response(
          `<title>Spring</title>${files
            .map(([id, name, kind]) =>
              kind === 'folder'
                ? `<div class="flip-entry" id="entry-${id}"><a href="https://drive.google.com/drive/folders/${id}"><div aria-label="Folder"></div><div class="flip-entry-title">${name}</div></a></div>`
                : `<div class="flip-entry" id="entry-${id}"><a href="https://drive.google.com/file/d/${id}/view?usp=drive_web"><img src="https://drive-thirdparty.googleusercontent.com/16/type/${kind}"><div class="flip-entry-title">${name}</div></a></div>`,
            )
            .join('')}`,
          { headers: { 'content-type': 'text/html; charset=utf-8' } },
        )
      }

      if (host === 'drive.usercontent.google.com') {
        // Names as UTF-8, which a header shows one byte a letter.
        const raw = (name: string) => Buffer.from(name).toString('latin1')
        const names: Record<string, string> = {
          shared1: 'filename="Beach.png"',
          shared2: `filename="${raw('Bánh mì 1.png')}"; filename*=UTF-8''B%C3%A1nh%20m%C3%AC%201.png`,
          shared3: `filename="${raw('Bánh mì 2.png')}"`,
          shared4: 'filename=plain.png',
          // A name that looks like the other way of giving one.
          shared5: `filename="notes; filename*=UTF-8''photo.png"`,
        }
        const name = names[u.searchParams.get('id') ?? '']
        return name
          ? new Response(await png().blob(), {
              headers: { 'content-disposition': `attachment; ${name}` },
            })
          : new Response('<html>Sign in</html>', { headers: { 'content-type': 'text/html' } })
      }
      if (host === 'api.trello.com' || host === 'trello.com') {
        const who = req.headers.get('authorization')
        const own = `OAuth oauth_consumer_key="${'ab12'.repeat(8)}", oauth_token="ATTA_token"`
        if (who !== own)
          return new Response(who ? 'invalid key' : 'unauthorized permission requested', {
            status: 401,
          })
        if (host === 'trello.com')
          return new Response(null, {
            status: 302,
            headers: { location: `https://files.trello.com/${p.split('/').at(-1)}?sig=1` },
          })
        const answer = state.trello(p.replace('/1/', ''), body)
        return answer ? json(answer) : new Response('Board not found', { status: 404 })
      }
      if (host === 'script.google.com') {
        state.scriptSaid = state.script(
          body && JSON.stringify(body),
          u.searchParams.get('file') ?? undefined,
        )
        return new Response(null, {
          status: 302,
          headers: {
            location: 'https://script.googleusercontent.com/macros/echo?user_content_key=1',
          },
        })
      }
      if (host === 'script.googleusercontent.com')
        return req.method === 'GET' ? new Response(state.scriptSaid) : json({}, 405)
      if (host === 'files.trello.com')
        return req.headers.has('authorization') ? json({}, 400) : png()
      if (host === 'api.airtable.com') {
        if (req.headers.get('authorization') !== 'Bearer pat_key')
          return json({ error: { type: 'AUTHENTICATION_REQUIRED', message: 'Who?' } }, 401)
        const answer = state.airtable(p.replace('/v0/', ''), body?.fields)
        const type = 'INVALID_PERMISSIONS_OR_MODEL_NOT_FOUND'
        return answer ? json(answer) : json({ error: { type, message: 'Invalid' } }, 403)
      }
      if (host === 'api.notion.com') {
        const error = (status: number, code: string) =>
          json({ object: 'error', status, code, message: `Notion says ${code}` }, status)
        if (req.headers.get('authorization') !== `Bearer ${state.notionKey}`)
          return error(401, 'unauthorized')
        if (!req.headers.get('notion-version')) return error(400, 'missing_version')
        const answer = state.notion(p.replace('/v1/', ''), body)
        return answer ? json(answer) : error(404, 'object_not_found')
      }
      // Buffer, by its published schema: a key of its account, which is in two organizations.
      if (host === 'api.buffer.com') {
        if (req.headers.get('authorization') !== 'Bearer buffer-key')
          return json({ errors: [{ message: 'Access token is not valid' }] }, 401)
        const { query, variables: v } = body
        const now = (post: any) => {
          if (post.status === 'sending' && !post.busy--)
            Object.assign(
              post,
              state.bufRefused
                ? { status: 'error', error: { message: state.bufRefused } }
                : { status: 'sent', externalLink: `https://social.example/${post.id}` },
            )
          return post
        }
        if (query.includes('createPost(')) {
          const input = v.input
          const wrong =
            input.metadata?.pinterest && !input.text
              ? 'Text is required'
              : input.assets.some((a: any) =>
                    Object.values<any>(a).some(
                      ({ id }) => !state.bufUploads.some((u) => u.id === id),
                    ),
                  )
                ? 'Asset not found.'
                : undefined
          if (wrong)
            return json({
              data: { createPost: { __typename: 'InvalidInputError', message: wrong } },
            })
          const post = {
            id: `bp${++seq}`,
            status: 'sending',
            busy: state.bufBusy,
            text: input.text,
            externalLink: null,
            error: null,
            createdAt: new Date().toISOString(),
            metrics: null,
            metadata: { title: input.metadata?.youtube?.title ?? input.metadata?.pinterest?.title },
            input,
          }
          state.bufPosts.unshift(post)
          return json({ data: { createPost: { __typename: 'PostActionSuccess', post } } })
        }
        if (query.includes('engagementInboxByChannelIds')) {
          const list = state.bufComments.filter(
            (x) => x.channelId === v.channel && x.publishedAt >= v.since,
          )
          const from = Number(v.after ?? 0)
          const pageInfo = { hasNextPage: from + 2 < list.length, endCursor: String(from + 2) }
          const edges = list.slice(from, from + 2).map((node) => ({ node }))
          return json({ data: { engagementInboxByChannelIds: { pageInfo, edges } } })
        }
        const act = /(replyTo|reactTo)Engagement/.exec(query)?.[0]
        if (act)
          return json({
            data: {
              [act]: state.bufRefused
                ? {
                    message: state.bufRefused,
                    usageLimit: { resetsAt: new Date(Date.now() + 5 * 3600_000).toISOString() },
                  }
                : { __typename: `${act[0].toUpperCase()}${act.slice(1)}Success` },
            },
          })
        if (query.includes('post(input'))
          return json({ data: { post: now(state.bufPosts.find((x) => x.id === v.id)) } })
        if (query.includes('channel(input'))
          return json({ data: { channel: { metadata: { boards: state.bufBoards } } } })
        if (query.includes('channels('))
          return json({ data: { channels: v.org === 'o1' ? state.bufChannels : [] } })
        if (v.channel) {
          const list = state.bufPosts
            .filter((x) => x.input.channelId === v.channel && (!v.since || x.createdAt >= v.since))
            .filter((x) => !query.includes('status: [sent]') || x.status === 'sent')
          const from = Number(v.after ?? 0)
          const end = query.includes('$after') ? from + 2 : list.length
          const pageInfo = { hasNextPage: end < list.length, endCursor: String(end) }
          const edges = list.slice(from, end).map((node) => ({ node }))
          return json({ data: { posts: { pageInfo, edges } } })
        }
        if (!body.variables.org)
          return json({
            data: {
              account: {
                organizations: ['o1', 'o2'].map((id) => ({ id, entitlements: state.bufPlan })),
              },
            },
          })
        const ideas = query.includes('ideas(')
        if (ideas && state.bufferIdeas === 'not allowed')
          return json({ errors: [{ message: 'No', extensions: { code: 'FORBIDDEN' } }] })
        const mine = ideas ? (state.bufferIdeas as any[]) : state.bufferPosts
        const all = body.variables.org === 'o1' ? mine : []
        const from = Number(body.variables.after ?? 0)
        const more = from + 2 < all.length
        return json({
          data: {
            [ideas ? 'ideas' : 'posts']: {
              pageInfo: { hasNextPage: more, endCursor: more ? String(from + 2) : null },
              edges: all.slice(from, from + 2).map((node) => ({ node })),
            },
          },
        })
      }
      if (host === 'uploads.buffer.com') {
        if (req.headers.get('authorization') !== 'Bearer buffer-key')
          return json({ error: 'insufficient_scope' }, 403)
        const size = Number(req.headers.get('upload-length'))
        const put =
          req.method === 'PATCH' ? (await req.arrayBuffer()).byteLength : parseInt(body.slice(1))
        const at = p.split('/')[2]
        const file = at
          ? state.bufUploads.find((x) => x.id === at)!
          : {
              id: `ba${++seq}`,
              name: atob(/filename (\S+?),/.exec(req.headers.get('upload-metadata')!)![1]),
              type: ct,
              size: 0,
              of: size,
            }
        if (!at) state.bufUploads.push(file)
        else if (Number(req.headers.get('upload-offset')) !== file.size)
          return json({ error: 'wrong offset' }, 409)
        file.size += put
        return file.size === (file as any).of
          ? json({ id: file.id, status: 'ready' }, at ? 200 : 201)
          : new Response(null, {
              status: at ? 204 : 201,
              headers: { location: `/uploads/${file.id}` },
            })
      }
      if (host === 'www.dropbox.com')
        return u.searchParams.get('raw') === '1' && !u.searchParams.has('dl')
          ? png()
          : new Response('<html>Dropbox</html>', { headers: { 'content-type': 'text/html' } })

      // Someone's Nextcloud, as version 35 answers.
      if (host === 'cloud.example') {
        // A folder, of which it makes a ZIP. Its list is for programs.
        if (req.method === 'PROPFIND') {
          const isFolder = req.headers.get('authorization') === `Basic ${btoa('Fo1derF0rSpring:')}`
          const one = (name: string, prop: string) =>
            `<d:response><d:href>${p}${name}</d:href><d:propstat><d:prop>${prop}</d:prop></d:propstat></d:response>`
          const inIt = p.endsWith('/Old%2520/')
            ? ['b.png']
            : p.endsWith('/Spring/')
              ? ['10.png', '2.png', 'B%c3%ban%20%26%20tea.png']
              : ['a.png']
          return new Response(
            `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${
              isFolder
                ? one('', '<d:resourcetype><d:collection/></d:resourcetype>') +
                  (p.endsWith('/Old%2520/')
                    ? ''
                    : one('Old%2520/', '<d:resourcetype><d:collection/></d:resourcetype>')) +
                  one('Notes.md', '<d:getcontenttype>text/markdown</d:getcontenttype>') +
                  inIt.map((x) => one(x, '<d:getcontenttype>image/png</d:getcontenttype>')).join('')
                : one('', '<d:getcontenttype>image/png</d:getcontenttype>')
            }</d:multistatus>`,
            { status: 207 },
          )
        }
        if (p.endsWith('/s/Fo1derF0rSpring/download') && u.searchParams.has('files'))
          return new Response(await png().blob(), {
            headers: {
              'content-disposition': `attachment; filename="${u.searchParams.get('path')!.slice(1)}${u.searchParams.get('files')}"`,
            },
          })
        if (p === '/s/QGeTH6WK8GKbPbW/download')
          return Response.redirect(`https://${host}/public.php/dav/files/QGeTH6WK8GKbPbW`, 303)
        return p.startsWith('/public.php/')
          ? new Response(await png().blob(), {
              headers: {
                'content-disposition': `attachment; filename*=UTF-8''B%C3%A1nh%20m%C3%AC.png; filename="B%C3%A1nh%20m%C3%AC.png"`,
              },
            })
          : new Response('<html>Nextcloud</html>', { headers: { 'content-type': 'text/html' } })
      }

      if (p === '/photos/302899/pexels-photo-302899.jpeg' && host === 'images.pexels.com')
        return png()

      if (host === 'i.giphy.com' && p === '/JIX9t2j0ZTN9S.gif')
        return new Response(Bun.file(`${import.meta.dir}/wave.gif`))

      // Google Photos: the page of a link names the address of each photo on it.
      if (host === 'photos.app.goo.gl')
        return new Response(null, {
          status: 302,
          headers: { location: `https://photos.google.com/share/AF1QipAlbum_${p.slice(1)}?key=k` },
        })
      if (host === 'photos.google.com') {
        // An album is shown in parts, each with what to ask for the next.
        const on = { Cake: ['Cake'], Party: ['Party'], Album: ['Cake'] }
        const files = on[/AF1QipAlbum_(\w+)/.exec(p)?.[1] as keyof typeof on] ?? []
        const show = (f: string) =>
          `["AF1Qip-${f}",["https://lh3.googleusercontent.com/pw/${f}",640,480,null]]`
        const album = (next: string) => `"${next}",["AF1QipAlbum_Album","Spring",[1,2]]`
        if (p === '/_/PhotosUi/data/batchexecute') {
          const asked = String(body?.['f.req'])
          const ok = asked.includes(String.raw`[\"AF1QipAlbum_Album\",\"part2\",null,\"k\"]`)
          const part = ok ? `[null,[${show('Party')}],${album('')}]` : '[]'
          return new Response(`)]}'\n\n${JSON.stringify([['wrb.fr', 'snAcKc', part]])}`)
        }
        // The page of one photo shows that one too.
        const opened = /\/photo\/AF1Qip-(\w+)/.exec(p)?.[1]
        const said = [...files, ...(opened ? [opened] : [])].map(show)
        if (p.includes('AF1QipAlbum_Album')) said.push(album('part2'))
        return new Response(`<script>${said.join()}</script><script>${said.join()}</script>`, {
          headers: { 'content-type': 'text/html; charset=utf-8' },
        })
      }
      if (host === 'lh3.googleusercontent.com' && p.startsWith('/pw/')) {
        // Of a video "=d" is a picture.
        const film = p === '/pw/Party=dv'
        const name = p === '/pw/Cake=d' ? 'cake.jpg' : film ? 'party.mov' : 'party.mov.jpg'
        return new Response(film ? Bun.file(`${import.meta.dir}/film.mp4`) : await png().blob(), {
          headers: { 'content-disposition': `attachment;filename="${name}"` },
        })
      }

      // Shared albums of iCloud, of before iOS 27: each is on one server, which the others name.
      const content = 'https://cvws.icloud-content.com'
      if (host.endsWith('-sharedstreams.icloud.com')) {
        const [, token, , what] = p.split('/')
        if (host !== 'p40-sharedstreams.icloud.com')
          return json({ 'X-Apple-MMe-Host': 'p40-sharedstreams.icloud.com' }, 330)
        if (token !== 'B0Spring') return new Response(null, { status: 404 })
        if (what === 'webstream')
          return json({
            streamName: 'Spring',
            photos: [{ photoGuid: 'G-1' }, { photoGuid: 'G-2' }],
          })
        const { photoGuids } = body
        const files =
          photoGuids[0] === 'G-1' ? ['tiny.jpg', 'Beach.png'] : ['tiny.jpg', 'Waves.mp4']
        const items = files.map((name) => [
          name,
          { url_location: 'cvws.icloud-content.com', url_path: `/S/x/${name}?e=1` },
        ])
        return json({ items: Object.fromEntries(items) })
      }
      if (host === 'cvws.icloud-content.com') {
        const name = p.split('/').at(-1)!
        // Smaller sizes are no use, which their bytes show here.
        const file = name.endsWith('.mp4') ? Bun.file(`${import.meta.dir}/film.mp4`) : png().blob()
        return new Response(name.startsWith('tiny') ? 'x' : await file, {
          headers: { 'content-disposition': `attachment; filename*=UTF-8''${name}` },
        })
      }
      // Those of iOS 27 on: a photo's record, and the one of its file.
      if (/^(p64-)?ckdatabasews\.icloud\.com/.test(host)) {
        const asked = body
        if (p.endsWith('/public/records/resolve'))
          return json({
            results: [
              asked.shortGUIDs[0].value === '0aSpring-27'
                ? {
                    zoneID: { zoneName: 'SharedCollection-1' },
                    share: { fields: { 'cloudkit.title': { value: 'Spring' } } },
                    anonymousPublicAccess: {
                      token: 'pass+1',
                      databasePartition: 'https://p64-ckdatabasews.icloud.com:443',
                    },
                  }
                : { serverErrorCode: 'NOT_FOUND', requireAppleLogin: false },
            ],
          })
        if (u.searchParams.get('publicAccessAuthToken') !== 'pass+1')
          return json({ serverErrorCode: 'AUTHENTICATION_FAILED' }, 401)
        if (p.endsWith('/shared/changes/zone')) {
          const next = asked.zones[0].syncToken === 'part2'
          const a = (recordName: string, isHidden = 0) => ({
            recordType: 'CPLAsset',
            recordName,
            fields: { isHidden: { value: isHidden } },
          })
          const records = next
            ? [a('A-2'), a('A-3', 1), { recordType: 'CPLAsset', recordName: 'A-4', deleted: true }]
            : [{ recordType: 'CPLMaster', recordName: 'M/1', fields: {} }, a('A-1')]
          return json({ zones: [{ records, moreComing: !next, syncToken: 'part2' }] })
        }
        const size = (name: string, type: string, file: string) => ({
          [`res${name}Res`]: { value: { downloadURL: `${content}/B/${file}?e=1` } },
          [`res${name}FileType`]: { value: type },
        })
        const named = (name: string) => ({ value: Buffer.from(name).toString('base64') })
        const of: Record<string, unknown> = {
          'A-1': { masterRef: { value: { recordName: 'M/1' } } },
          'M/1': {
            itemType: { value: 'public.heic' },
            filenameEnc: named('Bún 1.HEIC'),
            ...size('Original', 'public.heic', 'tiny.heic'),
            ...size('JPEGMed', 'public.jpeg', '${f}'),
            ...size('JPEGThumb', 'public.jpeg', 'tiny.jpg'),
          },
          // Edited: as it is shown is beside the record of the photo.
          'A-2': {
            masterRef: { value: { recordName: 'M/2' } },
            ...size('JPEGFull', 'public.jpeg', '${f}'),
          },
          'M/2': {
            itemType: { value: 'public.jpeg' },
            filenameEnc: named('IMG_2.JPG'),
            ...size('Original', 'public.jpeg', 'tiny.jpg'),
          },
        }
        const { recordName } = asked.records[0]
        return json({ records: [{ recordName, fields: of[recordName] }] })
      }

      // Someone's Immich, as version 4 answers: an address with a photo's id is only there for a browser.
      if (host === 'photos.example') {
        const q = u.searchParams
        const known = q.get('key') === 'KQo3Z3-one' || q.get('slug') === 'my-photo'
        const album = q.get('key') === 'Agm8-album'
        const id = '37608420-960a-4b42-9baf-7c908991057'
        if (p === '/api/shared-links/me')
          return known || album
            ? json({
                type: album ? 'ALBUM' : 'INDIVIDUAL',
                assets: album ? [] : [{ id: `${id}1` }],
                ...(album && { album: { id: 'al1' } }),
              })
            : json({ message: 'Invalid share key' }, 401)
        // It lists an album by month.
        if (album && p === '/api/timeline/buckets')
          return json(['2031-04-01', '2031-03-01'].map((timeBucket) => ({ timeBucket, count: 1 })))
        if (album && p === '/api/timeline/bucket')
          return json({ id: [id + (q.get('timeBucket') === '2031-04-01' ? 1 : 2)] })
        // An iPhone photo, of which Immich has a JPEG for browsers.
        if (album && p.startsWith(`/api/assets/${id}3/`)) {
          if (p.endsWith('/original'))
            return new Response('\0\0\0\x18ftypheic', { headers: { 'content-type': 'image/heic' } })
          // Only a preview was made of this one.
          if (q.get('size') === 'fullsize') {
            q.set('size', 'preview')
            return new Response(null, { status: 302, headers: { location: `${p}?${q}` } })
          }
          return new Response(await new Bun.Image(await png().bytes()).jpeg().blob(), {
            headers: { 'content-disposition': `inline; filename*=UTF-8''IMG_3_preview.jpeg` },
          })
        }
        const nth = p.startsWith(`/api/assets/${id}`) && p.endsWith('/original') && p.at(-10)
        if (nth && (known || album))
          return new Response(await png().blob(), {
            headers: { 'content-disposition': `inline; filename*=UTF-8''B%C3%BAn%20${nth}.png` },
          })
        return new Response('<html>Immich</html>', {
          status: /^\/(share|s)\/[^/]+$/.test(p) ? 200 : 404,
          headers: { 'content-type': 'text/html' },
        })
      }

      // The newest Wingpost
      if (host === 'api.github.com')
        return state.release
          ? json({ tag_name: state.release })
          : json({ message: 'Not Found' }, 404)

      // YouTube asks a server in Europe about cookies, on every page
      if (host === 'www.youtube.com' && p === '/oembed') {
        const [id] = u.searchParams.get('url')?.match(/(new|old)video/) ?? []
        return id
          ? json({
              title: 'Soup & bread',
              author_name: 'Ana cooks',
              thumbnail_url: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
            })
          : new Response('Not Found', { status: 404 })
      }
      // Bluesky's own pictures, of photos and of videos.
      if (host === 'cdn.bsky.app' || (host === 'video.bsky.app' && p.endsWith('/thumbnail.jpg')))
        return png()
      if (host === 'i.ytimg.com')
        return p === '/vi/oldvideo/maxresdefault.jpg' ? new Response(null, { status: 404 }) : png()
      if (p === '/@anacooks' && req.headers.get('cookie') === 'SOCS=CAI')
        return new Response(
          '<link rel="alternate" type="application/rss+xml" href="https://files.example/feed.xml">',
          { headers: { 'content-type': 'text/html' } },
        )
      if (host === 'www.youtube.com' || host === 'youtu.be')
        return new Response('<title>Before you continue to YouTube</title>', {
          headers: { 'content-type': 'text/html' },
        })

      // Bluesky
      if (expiredAccess.has(req.headers.get('authorization') ?? ''))
        return json({ error: 'ExpiredToken', message: 'Token has expired' }, 400)
      // What an account's server does not know itself, it asks only where it is told to.
      if (
        /^(pds\.|bsky\.social)/.test(host) &&
        p.startsWith('/xrpc/app.bsky.') &&
        req.headers.get('atproto-proxy') !== 'did:web:api.bsky.app#bsky_appview'
      )
        return json(
          { error: 'InvalidRequest', message: `No service configured for ${p.slice(6)}` },
          400,
        )
      // Where each account is: one on a server of its own, the others on Bluesky's.
      if (host === 'plc.directory')
        return json({
          service: [
            {
              type: 'AtprotoPersonalDataServer',
              serviceEndpoint: p.includes('own.example')
                ? 'https://pds.own.example'
                : 'https://oyster.us-east.host.bsky.network',
            },
          ],
        })
      if (p.endsWith('com.atproto.server.createSession')) {
        if (body?.identifier === 'mai.own.example' && host !== 'pds.own.example')
          return json({ error: 'AuthenticationRequired', message: 'Invalid identifier' }, 401)
        if (body?.password === 'main-password')
          return json(
            {
              error: 'AuthFactorTokenRequired',
              message: 'A sign in code has been sent to your email address',
            },
            401,
          )
        if (body?.password !== state.blueskyPassword)
          return json(
            { error: 'AuthenticationRequired', message: 'Invalid identifier or password' },
            401,
          )
        return json({
          // A second account (work.bsky.social) is another account.
          did: `did:plc:${/^(work|mai)\./.exec(body.identifier)?.[1] ?? 'me'}`,
          handle: body.identifier,
          accessJwt: (blueskyAccess = 'acc'),
          refreshJwt: 'ref',
          emailConfirmed: !state.bskyNoVideo,
          didDoc: {
            service: [
              {
                type: 'AtprotoPersonalDataServer',
                // An account whose server names a strange address for it.
                serviceEndpoint: body.identifier.startsWith('odd.')
                  ? 'https://pds.example#not-an-api'
                  : 'https://pds.example',
              },
            ],
          },
        })
      }
      if (p.endsWith('com.atproto.server.refreshSession')) {
        const n = (req.headers.get('authorization') ?? '').match(/^Bearer ref(\d*)$/)
        // Refresh tokens rotate: each one works once, like the real PDS.
        if (!n || usedRefresh.has(n[0]))
          return json({ error: 'ExpiredToken', message: 'Token has expired' }, 400)
        usedRefresh.add(n[0])
        const next = Number(n[1] || 1) + 1
        return json({
          did: 'did:plc:me',
          handle: 'me.bsky.social',
          accessJwt: (blueskyAccess = `acc${next}`),
          refreshJwt: `ref${next}`,
        })
      }
      if (p.endsWith('app.bsky.actor.getProfile')) {
        const who = u.searchParams.get('actor')!
        const [name, it] =
          Object.entries(state.others).find(([n, x]) => n === who || x.id === who) ?? []
        if (!it && !/^(did:plc:(me|work|mai)$|me\.|work\.|mai\.|odd\.)/.test(who))
          return json({ error: 'InvalidRequest', message: 'Profile not found' }, 400)
        if (it)
          return json({
            did: it.id,
            handle: name,
            displayName: `The ${name}`,
            followersCount: it.followers,
          })
        return json({
          did: 'did:plc:me',
          handle: 'me.bsky.social',
          displayName: 'Me on Bluesky',
          avatar: 'https://files.example/avatars/bluesky.jpg',
          followersCount: state.followers,
          labels: state.bskyLabels,
        })
      }
      if (p.endsWith('app.bsky.feed.getAuthorFeed')) {
        const who = u.searchParams.get('actor')!
        const feed = postsOf(who).map(({ at, text, likes: likeCount }, i) => ({
          post: {
            uri: `at://${who}/app.bsky.feed.post/p${i}`,
            indexedAt: at,
            record: { text },
            likeCount,
            repostCount: 1,
            quoteCount: 0,
            replyCount: 1,
          },
        }))
        // One it only passed on.
        return json({
          cursor: feed.length < 40 ? undefined : 'more',
          feed: [
            ...feed,
            ...feed
              .slice(0, 1)
              .map((x) => ({ ...x, reason: { indexedAt: feed.at(-1)!.post.indexedAt } })),
          ],
        })
      }
      if (p.endsWith('app.bsky.actor.getPreferences')) return json({ preferences: state.bskyPrefs })
      if (p.endsWith('app.bsky.actor.searchActorsTypeahead'))
        return json({
          actors: state.people.map((x) => ({
            handle: `${x.toLowerCase()}.bsky.social`,
            displayName: x,
          })),
        })
      if (p.endsWith('com.atproto.identity.resolveHandle'))
        return json({
          did: `did:plc:${u.searchParams.get('handle')?.replace('me.bsky.social', 'me')}`,
        })
      if (p.endsWith('com.atproto.repo.uploadBlob')) {
        const cid = `bafy${++seq}`
        if (ct === 'application/json') state.bskyPages.set(cid, body)
        return json({ blob: { $type: 'blob', ref: { $link: cid }, mimeType: ct, size: 10 } })
      }
      if (p.endsWith('com.atproto.sync.getBlob'))
        return json(state.bskyPages.get(u.searchParams.get('cid')!))
      if (p.endsWith('com.atproto.repo.listRecords'))
        return json({
          records: state.bskyBlogs.filter((x) =>
            x.uri.includes(`/${u.searchParams.get('collection')}/`),
          ),
        })
      // Its token is for one server and one method.
      if (p.endsWith('com.atproto.server.getServiceAuth'))
        return json({ token: `${u.searchParams.get('aud')} ${u.searchParams.get('lxm')}` })
      if (host === 'video.bsky.app') {
        const auth = req.headers.get('authorization')
        const may = (aud: string, lxm: string) => auth === `Bearer ${aud} ${lxm}`
        if (p.endsWith('getUploadLimits')) {
          if (!may('did:web:video.bsky.app', 'app.bsky.video.getUploadLimits'))
            return json({ canUpload: false, error: 'invalid_token' }, 401)
          return state.bskyNoVideo
            ? json(
                { canUpload: false, error: 'unconfirmed_email', message: state.bskyNoVideo },
                401,
              )
            : json({ canUpload: true, remainingDailyVideos: 25 })
        }
        if (p.endsWith('uploadVideo')) {
          if (req.method !== 'POST' || !ct.startsWith('video/') || body === '<0 bytes>')
            return json({ error: 'InvalidRequest', message: 'No video' }, 400)
          if (
            !may('did:web:pds.example', 'com.atproto.repo.uploadBlob') ||
            !u.searchParams.get('did')
          )
            return json({ error: 'invalid_token' }, 401)
          // A file sent before is refused, naming its job.
          const jobId = `job-${body}`
          if (videoJobs.has(jobId))
            return json({ jobId, state: 'JOB_STATE_COMPLETED', error: 'already_exists' }, 409)
          videoJobs.set(jobId, 0)
          return json({ jobStatus: { jobId, did: 'did:plc:me', state: 'JOB_STATE_CREATED' } })
        }
        const jobId = u.searchParams.get('jobId')!
        const looks = (videoJobs.get(jobId) ?? 0) + 1
        videoJobs.set(jobId, looks)
        const job = { jobId, did: 'did:plc:me' }
        if (state.bskyBadVideo)
          return json({
            jobStatus: { ...job, state: 'JOB_STATE_FAILED', message: state.bskyBadVideo },
          })
        if (looks < 2)
          return json({ jobStatus: { ...job, state: 'JOB_STATE_ENCODING', progress: 40 } })
        return json({
          jobStatus: {
            ...job,
            state: 'JOB_STATE_COMPLETED',
            blob: {
              $type: 'blob',
              ref: { $link: `bafy-${jobId}` },
              mimeType: 'video/mp4',
              size: 10,
            },
          },
        })
      }
      if (p.endsWith('com.atproto.repo.createRecord')) {
        const n = ++seq,
          rkey = body?.rkey ?? `p${n}`
        // As a real server: a key in use fails inside it, as an internal error.
        if (records.has(rkey))
          return json({ error: 'InternalServerError', message: 'Internal Server Error' }, 500)
        // It names each post it replies to by its cid too.
        if (Object.values<any>(body?.record?.reply ?? {}).some((to) => !to.cid))
          return json({ error: 'InvalidRequest', message: 'reply has no cid' }, 400)
        const ref = {
          uri: `at://did:plc:me/${body?.collection ?? 'app.bsky.feed.post'}/${rkey}`,
          cid: `cid${n}`,
          value: body?.record ?? {},
          indexedAt: new Date().toISOString(),
        }
        records.set(rkey, ref)
        return json({ uri: ref.uri, cid: ref.cid })
      }
      // A post and who can reply to it or quote it, in one step.
      if (p.endsWith('com.atproto.repo.applyWrites')) {
        const [post] = body.writes
        if (records.has(post.rkey))
          return json({ error: 'InternalServerError', message: 'Internal Server Error' }, 500)
        const [ref, ...gates] = body.writes.map((w: any) => ({
          uri: `at://did:plc:me/${w.collection}/${w.rkey}`,
          cid: `cid${++seq}`,
          value: w.value,
          indexedAt: new Date().toISOString(),
        }))
        records.set(post.rkey, ref)
        state.bskyGates.push(...gates)
        return json({ results: [ref, ...gates].map(({ uri, cid }) => ({ uri, cid })) })
      }
      if (p.endsWith('com.atproto.repo.putRecord')) {
        // An article, which its post has the key of.
        if (body.collection === 'site.standard.document') {
          if (Buffer.byteLength(JSON.stringify(body)) > 150 * 1024)
            return json({ error: 'PayloadTooLarge', message: 'request entity too large' }, 413)
          const was = state.bskyArticles.get(body.rkey)
          if (body.swapRecord && body.swapRecord !== was?.cid)
            return json({ error: 'InvalidSwap', message: `Record was at ${was?.cid}` }, 400)
          const uri = `at://did:plc:me/${body.collection}/${body.rkey}`
          const made = { uri, cid: `cid${++seq}`, value: body.record }
          state.bskyArticles.set(body.rkey, made)
          return json({ uri, cid: made.cid })
        }
        if (body.collection === 'app.bsky.feed.repost') {
          // The key of the post: put there twice, it is one record.
          state.reposts.add(`bluesky ${body.record.subject.uri}`)
          return json({ uri: `at://${body.repo}/${body.collection}/${body.rkey}`, cid: 'cidr' })
        }
        if (body.collection === 'app.bsky.actor.profile') {
          if (body.swapRecord !== (state.bskyProfile?.cid ?? null))
            return json({ error: 'InvalidSwap', message: 'Record was at another' }, 400)
          state.bskyProfile = { cid: `cid${++seq}`, value: body.record }
          return json({
            uri: `at://did:plc:me/${body.collection}/self`,
            cid: state.bskyProfile.cid,
          })
        }
        if (body.collection === 'app.bsky.feed.threadgate') {
          const uri = `at://did:plc:me/${body.collection}/${body.rkey}`
          const was = state.bskyGates.find((g) => g.uri === uri)
          if (body.swapRecord !== (was?.cid ?? null))
            return json({ error: 'InvalidSwap', message: `Record was at ${was?.cid}` }, 400)
          const gate = { uri, cid: `cid${++seq}`, value: body.record }
          state.bskyGates = [...state.bskyGates.filter((g) => g !== was), gate]
          return json({ uri, cid: gate.cid })
        }
        const was = records.get(body?.rkey)
        if (!was || body.swapRecord !== was.cid)
          return json({ error: 'InvalidSwap', message: `Record was at ${was?.cid}` }, 400)
        const editedAt = new Date().toISOString()
        const ref = { ...was, cid: `cid${++seq}`, value: body.record, editedAt }
        records.set(body.rkey, ref)
        state.edits.push({ on: 'bluesky', id: ref.uri, text: body.record.text })
        return json({ uri: ref.uri, cid: ref.cid })
      }
      if (p.endsWith('com.atproto.repo.deleteRecord')) {
        const all = body?.collection === 'site.standard.document' ? state.bskyArticles : records
        all.delete(body?.rkey)
        return json({})
      }
      if (p.endsWith('com.atproto.repo.getRecord')) {
        const [rkey, kind] = ['rkey', 'collection'].map((k) => u.searchParams.get(k) ?? '')
        if (kind === 'app.bsky.actor.profile' && state.bskyProfile)
          return json({ uri: `at://did:plc:me/${kind}/self`, ...state.bskyProfile })
        const ref = kind.endsWith('.threadgate')
          ? state.bskyGates.find((g) => g.uri.endsWith(`/${rkey}`))
          : kind === 'site.standard.document'
            ? state.bskyArticles.get(rkey)
            : records.get(rkey)
        return ref
          ? // As a real server: the fields of an object come back in an order of its own.
            json({
              uri: ref.uri,
              cid: ref.cid,
              value: JSON.parse(JSON.stringify(ref.value), (_, v) =>
                v && typeof v === 'object' && !Array.isArray(v)
                  ? Object.fromEntries(Object.entries(v).toReversed())
                  : v,
              ),
            })
          : json({ error: 'RecordNotFound', message: 'Could not locate record' }, 400)
      }
      if (p.endsWith('app.bsky.feed.searchPosts')) {
        const word = u.searchParams.get('q')!.slice(1, -1).toLowerCase()
        return json({
          posts: state.bskyPosts.filter(
            (x) =>
              x.record.text.toLowerCase().includes(word) &&
              x.indexedAt >= u.searchParams.get('since')!,
          ),
        })
      }
      if (p.endsWith('app.bsky.notification.listNotifications')) {
        // Newest first, in pages, like the real API.
        const from = Number(u.searchParams.get('cursor') ?? 0),
          n = Number(u.searchParams.get('limit') ?? 50)
        const page = state.bskyNotifications.slice(from, from + n)
        return json({
          notifications: page,
          cursor: from + n < state.bskyNotifications.length ? String(from + n) : undefined,
        })
      }
      if (p.endsWith('app.bsky.embed.getEmbedExternalView')) {
        const refs = u.searchParams.getAll('uris').map((uri) => ({ uri, cid: 'cidofit' }))
        return json(
          u.searchParams.get('url')!.endsWith('/letter')
            ? { associatedRefs: refs }
            : { unverifiedAssociatedRefs: refs },
        )
      }
      if (p.endsWith('app.bsky.feed.getPosts'))
        return json({
          posts: u.searchParams.getAll('uris').map((uri) => {
            const { indexedAt, editedAt } = records.get(uri.split('/').pop()!) ?? {}
            const counts = {
              likeCount: state.bskyLikes,
              repostCount: 2,
              quoteCount: 1,
              replyCount: 3,
              bookmarkCount: state.saves,
            }
            const viewer = { embeddingDisabled: uri.endsWith('/noquotes') }
            const labels = state.bskyPostLabels.map((x) => ({ ...x, uri }))
            return { uri, cid: 'cidofit', ...counts, indexedAt, editedAt, viewer, labels }
          }),
        })

      const notTold = u.searchParams.get('redirect_uri')?.startsWith('https://new.example.com')
      // X
      if (host.includes('x.com') || host.includes('twitter.com')) {
        const auth = req.headers.get('authorization') ?? ''
        // Sign in with X (OAuth 2.0): `good-code` is @me_x, `code-2` is @second_x. A refresh token
        // is good once, and brings a new pair.
        if (p === '/2/oauth2/token') {
          if (!/^x-id\d?:./.test(atob(auth.replace('Basic ', ''))))
            return json({ error: 'unauthorized_client', error_description: 'Bad client' }, 401)
          const old = body?.refresh_token
          const by =
            body?.grant_type === 'refresh_token'
              ? state.xRefresh.get(old)
              : { 'good-code': '42', 'code-2': '43' }[body?.code as string]
          if (!by || (!old && !(body.code_verifier && body.redirect_uri)))
            return json(
              {
                error: 'invalid_request',
                error_description: 'Value passed for the token was invalid.',
              },
              400,
            )
          // The last pair goes: X keeps one per account and app.
          for (const m of [state.xAccess, state.xRefresh])
            for (const [k, v] of m) if (v === by) m.delete(k)
          const n = ++seq
          state.xAccess.set(`x-acc-${by}-${n}`, by)
          state.xRefresh.set(`x-ref-${by}-${n}`, by)
          return json({
            token_type: 'bearer',
            expires_in: state.xExpires,
            access_token: `x-acc-${by}-${n}`,
            refresh_token: `x-ref-${by}-${n}`,
            scope: state.xScopes,
          })
        }
        const me = state.xAccess.get(auth.replace('Bearer ', ''))
        if (!me) return json({ title: 'Unauthorized', status: 401 }, 401)
        if (p === '/2/users/me')
          return json({
            data: {
              ...(me === '43'
                ? { id: '43', name: 'Second on X', username: 'second_x' }
                : { id: '42', name: 'Me on X', username: 'me_x' }),
              ...(u.searchParams.get('user.fields')?.includes('subscription_type')
                ? { subscription_type: state.xSubscription }
                : {}),
              ...(u.searchParams.get('user.fields')?.includes('profile_image_url')
                ? { profile_image_url: 'https://files.example/avatars/x_normal.jpg' }
                : {}),
              ...(u.searchParams.get('user.fields')?.includes('public_metrics')
                ? { public_metrics: { followers_count: state.followers } }
                : {}),
            },
          })
        if (p === '/2/tweets' && req.method === 'POST') {
          const id = String(1800000000000000000n + BigInt(++seq))
          // The account's own posts, for its timeline.
          state.xPosts.unshift({
            id,
            by: me,
            reply: !!body.reply,
            text: body.media ? `${body.text} https://x.com/pic` : body.text,
            at: Date.now(),
          })
          return json({ data: { id, text: body.text } })
        }
        // Articles: a draft, whose words are checked as X's API description has them, then its post.
        if (p === '/2/articles/draft') {
          const wrong = wrongArticle(body, (id) => state.xMedia[id])
          if (wrong) return json({ title: 'Invalid Request', detail: wrong, status: 400 }, 400)
          const id = String(1900000000000000000n + BigInt(++seq))
          state.xArticles.set(id, { ...body, by: me })
          return json({ data: { id, title: body.title } }, 201)
        }
        const article = p.match(/^\/2\/articles\/(\d+)\/publish$/)
        if (article) {
          const draft = state.xArticles.get(article[1])
          if (draft?.by !== me || draft.post) return json({ title: 'Not Found', status: 404 }, 404)
          draft.post = String(1800000000000000000n + BigInt(++seq))
          state.xPosts.unshift({
            id: draft.post,
            by: me,
            reply: false,
            text: `https://x.com/i/article/${article[1]}`,
            article: { title: draft.title },
            at: Date.now(),
          })
          return json({ data: { post_id: draft.post } })
        }
        if (/^\/2\/users\/4[23]\/retweets$/.test(p)) {
          state.reposts.add(`x ${body.tweet_id}`)
          return json({ data: { retweeted: true } })
        }
        if (/^\/2\/tweets\/\w+\/hidden$/.test(p) && req.method === 'PUT')
          return json({ data: { hidden: body.hidden } })
        if (p.startsWith('/2/tweets/') && req.method === 'DELETE')
          return json({ data: { deleted: true } })
        const xNumbers = {
          public_metrics: {
            impression_count: 500,
            like_count: 10,
            retweet_count: 2,
            quote_count: 0,
            reply_count: 1,
            bookmark_count: state.saves,
          },
        }
        // Newest first, in pages, only what was asked for.
        const own = p.match(/^\/2\/users\/(4[23])\/tweets$/)
        if (own) {
          const q = u.searchParams
          const from = Number(q.get('pagination_token') ?? 0),
            n = Number(q.get('max_results') ?? 10)
          const all = state.xPosts
            .filter(
              (t: any) =>
                t.by === own[1] &&
                !(state.behind && t.text) &&
                (t.at ?? 0) >= Date.parse(q.get('start_time') ?? '1970-01-01T00:00:00Z') &&
                !(t.reply && q.get('exclude')?.includes('replies')) &&
                BigInt(t.id) > BigInt(q.get('since_id') ?? 0) &&
                BigInt(t.id) < BigInt(q.get('until_id') ?? '9000000000000000000'),
            )
            .toSorted((a, b) => (BigInt(a.id) < BigInt(b.id) ? 1 : -1))
          const page = all.slice(from, from + n)
          return json({
            data: page.length
              ? page.map((t: any) => ({
                  id: t.id,
                  // As X writes it: links made short, and signs as HTML.
                  text: t.text
                    ?.replace(/https?:\/\/\S+/g, 'https://t.co/abc')
                    .replaceAll('&', '&amp;'),
                  ...(q.get('tweet.fields')?.includes('article') && { article: t.article }),
                  ...xNumbers,
                }))
              : undefined,
            meta: from + n < all.length ? { next_token: String(from + n) } : {},
          })
        }
        if (p === '/2/users')
          return json({
            data: (u.searchParams.get('ids') ?? '')
              .split(',')
              .map((id) => state.xPeople[id] && { id, ...state.xPeople[id] })
              .filter(Boolean),
          })
        // v2 media upload: initialize, append, finalize (video is "processed" once), status, alt text.
        if (p === '/2/media/upload/initialize') {
          const id = `media${++seq}`
          state.xMedia[id] = { ...body, parts: 0, alt: null }
          return json({ data: { id, media_key: `3_${id}`, expires_after_secs: 86400 } })
        }
        const mu = p.match(/^\/2\/media\/upload\/([^/]+)\/(append|finalize)$/)
        if (mu && state.xMedia[mu[1]]) {
          if (mu[2] === 'append') {
            state.xMedia[mu[1]].parts++
            return new Response(null, { status: 204 })
          }
          const video = state.xMedia[mu[1]].media_category === 'tweet_video'
          return json({
            data: {
              id: mu[1],
              size: state.xMedia[mu[1]].total_bytes,
              ...(video ? { processing_info: { state: 'pending', check_after_secs: 1 } } : {}),
            },
          })
        }
        if (p === '/2/media/upload' && req.method === 'GET')
          return json({
            data: {
              id: u.searchParams.get('media_id'),
              processing_info: { state: 'succeeded', progress_percent: 100 },
            },
          })
        if (p === '/2/media/subtitles') {
          const track = state.xMedia[body?.subtitles?.id]
          if (track?.media_category !== 'subtitles' || !state.xMedia[body.id])
            return json({ detail: 'Not a subtitle file' }, 400)
          state.xMedia[body.id].subtitles = body.subtitles
          return json({ data: { id: body.id } })
        }
        if (p === '/2/media/metadata') {
          if (state.xMedia[body?.id]) state.xMedia[body.id].alt = body.metadata?.alt_text?.text
          return json({ data: { id: body?.id } })
        }
        // The two accounts the mock signs in: @me_x (42) and @second_x (43).
        if (/^\/2\/users\/4[23]\/mentions/.test(p)) {
          // Newest first, in pages, like the real API.
          const from = Number(u.searchParams.get('pagination_token') ?? 0),
            n = Number(u.searchParams.get('max_results') ?? 10)
          // Only those made since start_time, like the real API.
          const start = u.searchParams.get('start_time') ?? ''
          const since = state.xMentions.filter((t: any) => !t.created_at || t.created_at >= start)
          const page = since.slice(from, from + n)
          return json({
            data: page.length ? page : undefined,
            meta: from + n < since.length ? { next_token: String(from + n) } : {},
          })
        }
        if (p === '/2/tweets' && req.method === 'GET')
          return json({
            includes:
              u.searchParams.get('expansions') === 'attachments.poll_ids'
                ? {
                    polls: [
                      {
                        id: '1',
                        options: state.pollVotes.map((votes, i) => ({ position: i + 1, votes })),
                      },
                    ],
                  }
                : undefined,
            data: (u.searchParams.get('ids') ?? '').split(',').map((id) => ({
              id,
              ...xNumbers,
            })),
          })
      }

      // Facebook
      if (host.includes('facebook.com')) {
        // Like Graph, take the token from the Authorization header; one in the URL or body is refused here.
        const token = (req.headers.get('authorization') ?? '').replace(/^Bearer /, '')
        if (u.searchParams.has('access_token') || body?.access_token)
          return json(
            { error: { message: 'mock: token must not be in the URL or body', code: 1 } },
            400,
          )
        if (req.method === 'DELETE') return json({ success: true })
        if (p.endsWith('/likes') && req.method === 'POST') return json({ success: true })
        if (body?.is_hidden || body?.hide || u.searchParams.has('is_hidden'))
          return json({ success: true })
        if (u.searchParams.get('fields') === 'followers_count')
          return json({ id: p.split('/').pop(), followers_count: state.followers })
        // A story's video, with the size said before it.
        const file = p.match(/^\/video-upload\/v25\.0\/(v\d+)$/)?.[1]
        if (file) {
          const bytes = Number(req.headers.get('file_size'))
          if (token !== 'OAuth page-token' || req.headers.get('offset') !== '0' || !bytes)
            return json({ error: { message: 'mock: a story upload needs its headers' } }, 400)
          state.fbStories[++seq] = { video: file, bytes, at: Date.now() }
          state.fbVideos[file] = { post: `555_${seq}`, checks: 0 }
          return json({ success: true })
        }
        // Instagram's too: it says yes only to the whole file.
        const reel = p.match(/^\/ig-api-upload\/v25\.0\/(igc\d+)$/)?.[1]
        if (reel) {
          const size = req.headers.get('file_size')
          if (
            token !== 'OAuth page-token' ||
            req.headers.get('offset') !== '0' ||
            body !== `<${size} bytes>`
          )
            return json({ debug_info: { retriable: false, message: 'mock: not the file' } }, 400)
          state.igFbUploads[reel] = Number(size)
          return json({ success: true, message: 'Upload successful.' })
        }
        if (p.endsWith('/oauth/access_token')) {
          if (u.searchParams.get('grant_type') === 'fb_exchange_token')
            return json({ access_token: 'long-user-token' })
          if (u.searchParams.get('grant_type') === 'client_credentials')
            return u.searchParams.get('client_secret') === 'wrong'
              ? json({ error: { message: 'Error validating client secret.', code: 1 } }, 400)
              : json({ access_token: '123|app', token_type: 'bearer' })
          if (u.searchParams.get('code') !== 'good-code')
            return json({ error: { message: 'Invalid code', code: 100 } }, 400)
          return json({ access_token: state.metaToken ? 'config-token' : 'short-user-token' })
        }
        if (p.endsWith('/debug_token') && u.searchParams.get('input_token') === 'long-user-token')
          return token === '123|sec'
            ? json({
                data: { type: 'USER', data_access_expires_at: state.metaDataEnds ?? 0 },
              })
            : json({ error: { message: 'mock: wrong app', code: 190 } }, 400)
        if (p.endsWith('/debug_token'))
          return token === '123|sec' && u.searchParams.get('input_token') === 'config-token'
            ? json({ data: state.metaToken })
            : json({ error: { message: 'mock: wrong app or token', code: 190 } }, 400)
        const listed = (ids: string[]) => json({ data: ids.map((id) => ({ id })) })
        if (p.endsWith('/me/assigned_instagram_accounts')) return listed(state.metaShared)
        if (p.endsWith('/me') && token === 'config-token') return json({ client_business_id: 'b1' })
        if (p.endsWith('/b1/owned_instagram_accounts')) return listed(state.metaOwned)
        if (p.endsWith('/98') && token === 'config-token')
          return json({ id: '98', username: 'shop.insta', name: 'Shop on Instagram' })
        if (p.endsWith('/me/permissions')) {
          const all = [
            'pages_show_list',
            'pages_manage_posts',
            'pages_read_engagement',
            'pages_read_user_content',
            'pages_manage_engagement',
            'read_insights',
            'business_management',
            'instagram_basic',
            'instagram_content_publish',
            'instagram_manage_comments',
            'instagram_manage_contents',
            'instagram_manage_insights',
          ]
          return json({
            data: all.map((permission) => ({
              permission,
              status: state.fbDeclined.includes(permission) ? 'declined' : 'granted',
            })),
          })
        }
        if (p.endsWith('/me/accounts')) {
          const ours = [
            {
              id: '555',
              name: 'My Page',
              username: 'mypage',
              access_token: 'page-token',
              picture: { data: { url: 'https://files.example/avatars/facebook.jpg' } },
              // Instagram account 99 is linked to this Page.
              instagram_business_account: IG_ON_PAGE,
              ...(state.fbAddress && { location: state.fbAddress }),
            },
            { id: '777', name: 'Side Page', username: 'sidepage', access_token: 'side-token' },
          ]
          const more = Array.from({ length: 25 }, (_, i) => ({
            id: String(1000 + i),
            name: `Client ${i}`,
            access_token: `client-${i}`,
          }))
          const all = [...(state.fbMorePages ? more : []), ...ours].filter(
            (x) => !state.fbUnticked.includes(x.id),
          )
          // At most 25 at a time, as Graph gives by default.
          const from = Number(u.searchParams.get('after') ?? 0)
          const to = from + Math.min(Number(u.searchParams.get('limit') ?? 25), 25)
          return json({
            data: all.slice(from, to).map((x) => ({
              ...x,
              ...(u.searchParams.get('fields')?.includes('tasks') && {
                tasks: state.fbTasks[x.id] ?? [
                  'ADVERTISE',
                  'ANALYZE',
                  'CREATE_CONTENT',
                  'MESSAGING',
                  'MODERATE',
                  'MANAGE',
                ],
              }),
            })),
            ...(to < all.length && {
              paging: { cursors: { after: String(to) }, next: `${u.origin}${p}?after=${to}` },
            }),
          })
        }
        if (token === 'side-token' && p.endsWith('/777') && req.method === 'GET')
          return json({ id: '777', name: 'Side Page', username: 'sidepage' })
        if (token === 'side-token' && p.endsWith('/777/feed') && req.method === 'POST')
          return json({ id: `777_${++seq}` })
        if (token !== 'page-token' && !(token === 'config-token' && state.metaToken))
          return json(
            {
              error: { message: 'Invalid OAuth access token', type: 'OAuthException', code: 190 },
            },
            400,
          )
        // Instagram through Facebook: account 99, linked to Page 555, with its Page's token.
        const brand = u.searchParams
          .get('fields')
          ?.match(/^business_discovery\.username\((.+?)\)\{id([},])/)
        const other = brand && state.others[brand[1]]
        if (other && p.endsWith('/99'))
          return json({
            business_discovery: {
              id: other.id,
              username: brand[1],
              name: `The ${brand[1]}`,
              followers_count: other.followers,
              media: {
                data: postsOf(other.id).map((x, i) => ({
                  timestamp: x.at,
                  permalink: `https://www.instagram.com/p/o${i}/`,
                  caption: x.text,
                  like_count: x.likes,
                  comments_count: 2,
                  view_count: x.likes * 100,
                })),
              },
            },
          })
        if (brand && p.endsWith('/99'))
          return state.igBrands[brand[1]]
            ? json({ business_discovery: { id: state.igBrands[brand[1]] }, id: '99' })
            : json(
                {
                  error: {
                    message: 'Invalid user id',
                    type: 'OAuthException',
                    code: 110,
                    error_subcode: 2207013,
                    error_user_msg: `The user with username: ${brand[1]} cannot be found.`,
                  },
                },
                400,
              )
        if (p.endsWith('/99') && req.method === 'GET') return json(IG_ON_PAGE)
        if (p.endsWith('/99/likes')) return json({ success: true })
        if (/\/9[89]\/media$/.test(p) && req.method === 'POST') {
          const id = `igc${++seq}`
          if (body.location_id && !state.fbAddress)
            return json({ error: { message: 'Invalid location', code: 100 } }, 400)
          state.igFbContainers.push(body)
          if (!body.upload_type) return json({ id })
          // Its video comes next, to another server.
          state.igFbUploads[id] = 0
          return json({ id, uri: `https://rupload.facebook.com/ig-api-upload/v25.0/${id}` })
        }
        const made = p.match(/\/(igc\d+)$/)?.[1]
        if (made)
          return json({ status_code: state.igFbUploads[made] === 0 ? 'IN_PROGRESS' : 'FINISHED' })
        if (/\/9[89]\/media_publish$/.test(p)) {
          const id = `igm${++seq}`
          state.igFbPosts.unshift(id)
          return json({
            id,
            ...(state.igNoPoll && {
              caption_add_on_attachment_status: state.igFbContainers.at(-1).poll_attachment
                ? 'POLL_CREATION_FAILURE'
                : 'PROMPT_CREATION_FAILURE',
            }),
          })
        }
        // Who is invited to share a post: only those who take invites.
        if (/\/igm\d+\/collaborators$/.test(p)) {
          const asked: string[] = JSON.parse(state.igFbContainers.at(-1).collaborators ?? '[]')
          return json({
            data: asked
              .filter((x) => !state.igNoInvites.includes(x))
              .map((username) => ({
                id: '1',
                username,
                invite_status: state.igJoined.includes(username) ? 'Accepted' : 'Pending',
              })),
          })
        }
        // Songs for a reel: found by words, or trending.
        if (p.endsWith('/ig_audio')) {
          const words = (u.searchParams.get('search_query') ?? '').toLowerCase()
          return json({ audio: SONGS.filter((x) => x.title.toLowerCase().includes(words)) })
        }
        const song = SONGS.find((x) => p.endsWith(`/${x.audio_id}`))
        if (song) return json(song)
        // Read on its own: Meta takes no fields for it.
        if (/\/igm\d+\/poll_attachment$/.test(p)) {
          const asked = JSON.parse(state.igFbContainers.at(-1).poll_attachment ?? 'null')
          return json({
            poll_attachment: asked && {
              ...asked,
              option_a_votes_percentage: 0.75,
              option_b_votes_percentage: 0.25,
              total_votes: 4,
            },
          })
        }
        // Posts of others that tag the account, or the Page.
        if (p.endsWith('/99/tags')) return json({ data: state.igTags })
        if (p.endsWith('/99/collaboration_invites')) {
          if (req.method === 'GET')
            return json({
              data: state.igInvites,
              paging: { ...(state.igInvitesMore && { next: 'https://graph.facebook.com/next' }) },
            })
          const at = state.igInvites.findIndex((x) => x.media_id === body.media_id)
          if (at < 0)
            return json({ error: { message: 'Unsupported post request', code: 100 } }, 404)
          state.igInvites.splice(at, 1)
          return json({ success: true })
        }
        if (p.endsWith('/555/tagged')) {
          const from = Number(u.searchParams.get('after') ?? 0)
          const end = from + state.tagsAPage
          return json({
            data: state.fbTagged.slice(from, end),
            paging: { cursors: { after: `${end}` }, next: state.fbTagged[end] && 'more' },
          })
        }
        // Its comments and numbers, as with Instagram login (comments in igComments).
        if (p.endsWith('/99/media'))
          return json({
            data: [...state.igFbPosts, ...Object.keys(state.igOlder)].map((id) => ({
              id,
              permalink: `https://www.instagram.com/p/${id}/`,
              media_type: 'IMAGE',
              timestamp: metaTime(Date.now()),
              ...state.igOlder[id],
              comments_count: (state.igComments[id] ?? []).reduce(
                (n, c) => n + 1 + (c.replies?.data.length ?? 0),
                0,
              ),
            })),
          })
        if (onlineFollowers(u)) return json(onlineFollowers(u))
        if (whoFollows(u)) return json(whoFollows(u))
        const igFb = p.match(/\/(igm\d+|c\d+)\/(comments|replies|insights)$/)
        if (igFb?.[2] === 'insights' && notWatched(u)) return json(notWatched(u), 400)
        if (igFb?.[2] === 'insights')
          return json({
            data: Object.entries({
              views: 500,
              likes: 20,
              comments: 4,
              shares: 1,
              saved: state.saves,
              ...state.igWatched,
            })
              .filter(([k]) => (u.searchParams.get('metric') ?? '').includes(k))
              .map(([name, value]) => ({ name, values: [{ value }] })),
          })
        if (igFb && req.method === 'POST') return json({ id: `igr${++seq}` })
        if (igFb) return json({ data: state.igComments[igFb[1]] ?? [] })
        if (/\/older\d+$/.test(p))
          return json({ media_url: 'https://files.example/avatars/older.png' })
        if (/\/igm\d+$/.test(p))
          return json({ permalink: `https://www.instagram.com/p/${p.split('/').pop()}/` })
        if (p.endsWith('/555') && req.method === 'GET')
          return json({
            id: '555',
            name: 'My Page',
            username: 'mypage',
            picture: { data: { url: 'https://files.example/avatars/facebook.jpg' } },
            is_published: !state.fbUnpublished,
            ...(state.fbAddress && { location: state.fbAddress }),
          })
        // Asked to read a page before a post links to it.
        if (p === '/v25.0/' && req.method === 'POST' && body.scrape === 'true')
          return json({ url: body.id, type: 'website', title: 'A page' })
        if (p.endsWith('/555/feed') && req.method === 'POST') {
          if (body.place && !state.fbAddress)
            return json({ error: { message: 'Invalid place', code: 100 } }, 400)
          // A colour to stand on is for words alone.
          if (body.text_format_preset_id && (body.link || body['attached_media[0]']))
            return json({ error: { message: 'Invalid parameter', code: 100 } }, 400)
          const id = `555_${++seq}`
          state.fbPosts.unshift({
            id,
            message: body.message,
            created_time: metaTime(Date.now()),
            from: { id: '555' },
            place: body.place,
            link: body.link,
          })
          return json({ id })
        }
        const film = /\/(v\d+)\/captions$/.exec(p)?.[1]
        if (film)
          return state.fbVideos[film] && /\.[a-z]{2}_[A-Z]{2}\.srt$/.test(body.captions_file?.name)
            ? json({ success: true })
            : json({ error: { message: 'Incorrect file name', code: 386 } }, 400)
        // Facebook takes a video at once and processes it after; its post has an id of its own.
        if (p.endsWith('/555/videos')) {
          const id = `555_${++seq}`
          state.fbVideos[`v${++seq}`] = { post: id, checks: 0 }
          state.fbPosts.unshift({
            id,
            message: body.description,
            created_time: metaTime(Date.now()),
            from: { id: '555' },
          })
          return json({ id: `v${seq}` })
        }
        if (p.endsWith('/555/stories'))
          return json({
            data: Object.entries(state.fbStories)
              .map(([post_id, x]) => ({
                post_id,
                status: 'PUBLISHED',
                creation_time: String(Math.floor((x.at ?? 0) / 1000)),
              }))
              .toReversed(),
          })
        // A photo story shows a photo uploaded before; a video story starts, takes the file, then ends.
        if (p.endsWith('/555/photo_stories')) {
          state.fbStories[++seq] = { photo: body.photo_id, at: Date.now() }
          return json({ success: true, post_id: String(seq) })
        }
        if (p.endsWith('/555/video_stories') && body.upload_phase === 'start') {
          const id = `v${++seq}`
          return json({
            video_id: id,
            upload_url: `https://rupload.facebook.com/video-upload/v25.0/${id}`,
          })
        }
        if (p.endsWith('/555/video_stories')) {
          const story = Object.entries(state.fbStories).find(([, x]) => x.video === body.video_id)
          if (!story?.[1].bytes)
            return json({ error: { message: 'No video was uploaded', code: 6000 } }, 400)
          story[1].ai = body.is_ai_generated === 'true'
          return json({ success: true, post_id: story[0] })
        }
        const fbVideo = state.fbVideos[p.split('/').pop()!]
        if (fbVideo)
          return json({
            status: fbVideo.checks++
              ? state.fbVideoStatus
              : { video_status: 'processing', processing_phase: { status: 'in_progress' } },
            post_id: fbVideo.post.split('_')[1],
            copyright_check_information: state.metaCopyright,
          })
        if (p.endsWith('/555/photos')) {
          state.fbPhotos[`ph${++seq}`] = body?.alt_text_custom
          return json({
            id: `ph${seq}`,
            post_id: body?.published === 'false' ? undefined : `555_${seq}`,
          })
        }
        if (/^\/v[\d.]+\/$/.test(p) && u.searchParams.has('ids'))
          return json(
            Object.fromEntries(
              u.searchParams
                .get('ids')!
                .split(',')
                .map((id) => [
                  id,
                  {
                    id,
                    ...(state.fbAlbum[id]?.length && {
                      comments: fbComments(state.fbAlbum[id], true, 'reverse_chronological', 100),
                    }),
                  },
                ]),
            ),
          )
        if (p.endsWith('/555/feed') && /subattachments/.test(u.searchParams.get('fields') ?? '')) {
          const data = Object.keys(state.fbAlbum).map((id) => ({
            media_type: 'photo',
            target: { id },
          }))
          return json({
            data: [{ id: '555_1', attachments: { data: [{ subattachments: { data } }] } }],
          })
        }
        if (p.endsWith('/555/feed') && req.method === 'GET') {
          // `since` filters posts by when they were made; comments come oldest first unless ordered.
          const posts = [
            {
              id: '555_1',
              message: 'hi',
              created_time: state.fbPostTime,
              comments: state.fbComments,
            },
            ...Object.entries(state.fbOlder).map(([id, comments]) => ({
              id,
              message: 'older',
              created_time: state.fbPostTime,
              comments,
            })),
          ]
          const since = Number(u.searchParams.get('since') ?? 0) * 1000
          // Replies under comments come only with filter(stream).
          const m = (u.searchParams.get('fields') ?? '').match(
            /comments(\.filter\(stream\))?(\.order\((\w+)\))?\.limit\((\d+)\)/,
          )
          // The posts made here only where they are looked for: the others are the Inbox's.
          if (since)
            return json({
              data: state.fbPosts
                .filter((x) => !state.behind && Date.parse(x.created_time) >= since)
                .toSorted((a, b) => Date.parse(b.created_time) - Date.parse(a.created_time)),
            })
          return json({
            data: posts.slice(0, Number(u.searchParams.get('limit') ?? 25)).map((x) => ({
              ...x,
              comments:
                m?.[4] === '0'
                  ? { data: [], summary: { total_count: x.comments.length } }
                  : fbComments(x.comments, !!m?.[1], m?.[3], Number(m?.[4] ?? 25)),
            })),
          })
        }
        // The next page of a post's comments.
        const onPage = p.match(/\/(555_1|555_old\d+)\/comments$/)?.[1]
        if (onPage && req.method === 'GET') {
          const q = u.searchParams
          return json(
            fbComments(
              state.fbOlder[onPage] ?? state.fbComments,
              q.get('filter') === 'stream',
              q.get('order'),
              Number(q.get('limit') ?? 25),
              Number(q.get('after') ?? 0),
            ),
          )
        }
        const under = p.match(/\/(555_\d+)\/comments$/)?.[1]
        if (under && req.method === 'GET')
          return json({ data: state.behind ? [] : state.fbPosts.filter((x) => x.under === under) })
        if (p.endsWith('/comments')) {
          const id = `c${++seq}`
          state.fbPosts.unshift({ id, under, message: body?.message, from: { id: '555' } })
          return json({ id })
        }
        // The AI label goes on a post already out, from v27.0 on.
        if (/\/555_\d+$/.test(p) && body?.message) {
          state.edits.push({ on: 'facebook', id: p.split('/').pop()!, text: body.message })
          return json({ success: true })
        }
        if (/\/555_\d+$/.test(p) && req.method === 'POST') {
          const post = state.fbPosts.find((x) => p === `/v27.0/${x.id}`)
          if (!post || body?.is_ai_generated !== 'true')
            return json({ error: { message: 'mock: unknown post change', code: 100 } }, 400)
          post.ai = true
          return json({ success: true })
        }
        const shows = Object.entries(state.fbVideos).find(([, x]) => p.endsWith(`/${x.post}`))?.[0]
        if (shows && u.searchParams.get('fields') === 'attachments{media_type,target}')
          return json({ attachments: { data: [{ media_type: 'video', target: { id: shows } }] } })
        if (p.endsWith('/555/insights')) {
          const name = u.searchParams.get('metric')!
          const all = state.audience?.[name.replace('page_follows_', '')]
          // The newest day may have none yet.
          const values = [{ value: Object.fromEntries(all ?? []) }, {}]
          return json({ data: all ? [{ name, period: 'day', values }] : [] })
        }
        if (u.searchParams.get('metric') === 'post_video_retention_graph') {
          const value = Object.fromEntries(Array.from({ length: 41 }, (_, i) => [i, 1 - i / 50]))
          return json({ data: [{ name: 'post_video_retention_graph', values: [{ value }] }] })
        }
        if (/\/555_\d+\/insights$/.test(p))
          return json({
            data: [{ name: 'post_video_avg_time_watched', values: [{ value: state.fbWatched }] }],
          })
        if (/\/555_\d+$/.test(p)) {
          // Meta retired post_impressions (Nov 2025): asking for it fails the whole request.
          if (/\bpost_impressions\b/.test(u.searchParams.get('fields') ?? ''))
            return json(
              {
                error: { code: 100, message: '(#100) The value must be a valid insights metric' },
              },
              400,
            )
          if (state.fbDeclined.includes('pages_read_user_content'))
            return json(
              {
                error: {
                  code: 10,
                  message: "(#10) This endpoint requires the 'pages_read_user_content' permission",
                },
              },
              400,
            )
          return json({
            reactions: { summary: { total_count: 4 } },
            comments: { summary: { total_count: 1 } },
            shares: { count: 1 },
            insights: { data: [{ name: 'post_media_view', values: [{ value: 300 }] }] },
          })
        }
      }

      // Mastodon
      if (host === 'social.example' || host === 'other.example') {
        if (p.startsWith('/@'))
          return new Response('<title>Ana (@ana@social.example)</title>', {
            headers: { 'content-type': 'text/html' },
          })
        if (p === '/api/v1/apps' && req.method === 'POST') {
          state.mastoApp = body
          return json({ id: '7', client_id: 'masto-app', client_secret: 'masto-secret' })
        }
        if (p === '/oauth/token') {
          const token = { 'good-code': 'masto-token', 'work-code': 'masto-token-2' }[
            body?.code as string
          ]
          return token &&
            body.client_secret === 'masto-secret' &&
            body.redirect_uri === state.mastoApp?.redirect_uris
            ? json({
                access_token: token,
                scope:
                  state.mastoKind === 'sharkey'
                    ? 'read write follow push'
                    : (state.mastoScopes?.join(' ') ?? state.mastoApp.scopes),
              })
            : json({ error: 'invalid_grant', error_description: 'The code is not valid.' }, 400)
        }
        if (p === `/api/${state.mastoKind ? 'v1' : 'v2'}/instance`)
          return json({
            max_toot_chars: state.mastoKind === 'akkoma' ? state.mastoMaxChars : undefined,
            configuration: state.mastoKind !== 'akkoma' && {
              statuses: {
                max_characters: state.mastoMaxChars,
                max_media_attachments: state.mastoMaxFiles,
              },
              media_attachments: {
                image_size_limit: state.mastoMaxImage,
                image_matrix_limit: state.mastoMaxPixels,
              },
            },
          })
        // masto-token-2 is a second account on the same server.
        const auth = req.headers.get('authorization')
        if (auth !== 'Bearer masto-token' && auth !== 'Bearer masto-token-2')
          return json({ error: 'The access token is invalid' }, 401)
        const has = (scope: string) =>
          !state.mastoScopes ||
          state.mastoScopes.includes(scope) ||
          state.mastoScopes.includes(scope.split(':')[0])
        const outside = json({ error: 'This action is outside the authorized scopes' }, 403)
        if (p.startsWith('/api/v1/statuses/') && req.method === 'DELETE')
          return json({ id: p.split('/').pop(), text: '' })
        if (p === '/api/v1/accounts/verify_credentials')
          return json({
            ...(auth === 'Bearer masto-token-2'
              ? { id: '102', username: 'work', acct: 'work' }
              : { id: '101', username: 'me', acct: 'me' }),
            display_name: 'Me on Mastodon',
            avatar_static: 'https://files.example/avatars/mastodon.png',
            ...(state.mastoLimited && { limited: true }),
            moved: state.mastoMoved && { id: '900', acct: state.mastoMoved },
            followers_count: state.followers,
          })
        if (p === '/api/v1/accounts/search')
          return json(
            // The first is on this server.
            state.people.map((x, i) => ({
              acct: x.toLowerCase() + (i ? '@other.example' : ''),
              display_name: x,
            })),
          )
        if (p === '/api/v1/apps/verify_credentials' && state.mastoKind === 'sharkey')
          return json({ name: 'Wingpost', scopes: ['write:notes', 'write:drive', 'read:account'] })
        if (p === '/api/v2/media') {
          const id = `m${++seq}`
          const video = String(body?.file ?? '').includes('.mp4')
          state.mastoMedia[id] = { ...body, checks: 0 }
          return json(
            { id, url: video ? null : `https://social.example/m/${id}` },
            video ? 202 : 200,
          )
        }
        const mm = p.match(/^\/api\/v1\/media\/(\w+)$/)
        if (mm && state.mastoMedia[mm[1]]) {
          // Like Mastodon: 206 and no url while processing (one check here), then 200 with the url.
          const done = state.mastoMedia[mm[1]].checks++ > 0
          return json(
            { id: mm[1], url: done ? `https://social.example/m/${mm[1]}` : null },
            done ? 200 : 206,
          )
        }
        const mastoLink = (id: string) =>
          `https://social.example/${state.mastoKind ? 'notes' : '@me'}/${id}`
        if (p === '/api/v1/statuses' && req.method === 'POST') {
          // Like Mastodon, a create sent again with the same Idempotency-Key gets the first answer.
          const k = req.headers.get('idempotency-key') ?? `none${++seq}`
          if (!state.mastoStatuses.has(k)) {
            const id = String(1000 + ++seq)
            state.mastoStatuses.set(k, {
              ...body,
              id,
              url: mastoLink(id),
              created_at: new Date().toISOString(),
            })
          }
          const st = state.mastoStatuses.get(k)
          return json({ id: st.id, url: st.url })
        }
        if (p === '/api/v1/notifications') {
          if (!has('read:notifications')) return outside
          const max = u.searchParams.get('max_id'),
            n = Number(u.searchParams.get('limit') ?? 40)
          const kinds = u.searchParams.getAll('types[]')
          const all = state.mastoNotifications.filter(
            (x) =>
              (state.mastoKind === 'akkoma' || kinds.includes(x.type)) &&
              // Set aside there: only when asked for.
              (!x.filtered || u.searchParams.get('include_filtered') === 'true'),
          )
          const from = max ? all.findIndex((x) => x.id === max) + 1 : 0
          return json(all.slice(from, from + n))
        }
        if (p.startsWith('/api/v1/timelines/tag/')) {
          if (!has('read:statuses')) return outside
          return json(state.mastoTagged[decodeURIComponent(p.split('/').at(-1)!)] ?? [])
        }
        if (p === '/api/v1/accounts/lookup') {
          const acct = u.searchParams.get('acct')!
          const it = state.others[acct]
          if (!it) return json({ error: 'Record not found' }, 404)
          return json({
            id: it.id,
            username: acct.split('@')[0],
            acct,
            display_name: `The ${acct}`,
            url: `https://social.example/@${acct}`,
            followers_count: it.followers,
          })
        }
        if (/^\/api\/v1\/accounts\/\w+\/statuses$/.test(p)) {
          if (!has('read:statuses')) return outside
          const posts = postsOf(p.split('/')[4])
          if (posts.length)
            return json(
              posts.map((x, i) => ({
                id: `o${i}`,
                url: `https://social.example/o/${i}`,
                created_at: x.at,
                content: `<p>${x.text}</p>`,
                favourites_count: x.likes,
                reblogs_count: 1,
                replies_count: 1,
              })),
            )
          // Newest first; the words only as HTML.
          return json(
            [...state.mastoStatuses.values()]
              .toReversed()
              .slice(0, 20)
              .map((x) => ({ id: x.id, created_at: x.created_at, content: `<p>${x.status}</p>` })),
          )
        }
        const source = p.match(/^\/api\/v1\/statuses\/(\w+)\/source$/)
        if (source)
          return has('read:statuses')
            ? json({
                id: source[1],
                text: [...state.mastoStatuses.values()].find((x) => x.id === source[1])?.status,
                spoiler_text: '',
              })
            : outside
        if (p.endsWith('/reblog')) {
          const post = `mastodon ${p.split('/')[4]}`
          // As GoToSocial: asked twice, it boosts twice.
          state.reposts.add(state.reposts.has(post) ? `${post} again` : post)
          return json({ id: 'boost', reblog: { id: p.split('/')[4] } })
        }
        if (/^\/api\/v1\/statuses\/\w+\/pin$/.test(p)) {
          if (!has('write:accounts')) return outside
          state.pins.push(`mastodon ${p.split('/')[4]}`)
          return json({ id: p.split('/')[4], pinned: true })
        }
        if (/^\/api\/v1\/statuses\/\w+\/(un)?favourite$/.test(p))
          return has('write:favourites') ? json({ id: p.split('/')[4] }) : outside
        const one = p.match(/^\/api\/v1\/statuses\/(\w+)$/)
        if (one && req.method === 'PUT') {
          state.edits.push({ on: 'mastodon', id: one[1], text: body.status, files: body.media_ids })
          return json({ id: one[1] })
        }
        if (one && req.method === 'GET')
          return json({
            id: one[1],
            url: mastoLink(one[1]),
            favourites_count: 1,
            reblogs_count: 0,
            reblogged: state.reposts.has(`mastodon ${one[1]}`),
            replies_count: 0,
            // Its author lets everyone quote it, but for one.
            quote_approval: { current_user: one[1] === '13' ? 'denied' : 'automatic' },
            poll: { options: state.pollVotes.map((votes_count) => ({ votes_count })) },
            media_attachments: [...state.mastoStatuses.values()]
              .find((x) => x.id === one[1])
              ?.media_ids?.map((id: string) => ({ id })),
          })
        if (p === '/api/v1/statuses' && req.method === 'GET') {
          if (!has('read:statuses')) return outside
          if (state.mastoOld) return json({ error: 'Record not found' }, 404)
          if (state.mastoKind === 'akkoma')
            return json({ errors: { detail: 'Internal server error' } }, 400)
          return json(
            u.searchParams.getAll('id[]').map((id) => ({
              id,
              favourites_count: 5,
              reblogs_count: 2,
              replies_count: 1,
            })),
          )
        }
      }

      // Pixelfed: Mastodon's calls, less those it has not, with its own rules (read from its source).
      if (host === 'pixels.example') {
        const pixelScopes = (s: unknown) =>
          String(s)
            .split(' ')
            .every((x) => ['read', 'write', 'follow', 'push'].includes(x))
        if (p === '/api/v1/apps' && req.method === 'POST') {
          if (!pixelScopes(body.scopes)) return json({ error: 'invalid_scope' }, 400)
          state.pixelApp = body
          return json({ id: '7', client_id: 'pixel-app', client_secret: 'pixel-secret' })
        }
        if (p === '/oauth/token')
          return body?.code === 'good-code' &&
            body.client_secret === 'pixel-secret' &&
            body.redirect_uri === state.pixelApp?.redirect_uris
            ? json({
                token_type: 'Bearer',
                expires_in: 356 * 86400,
                access_token: 'pixel-token',
                refresh_token: 'pixel-again',
              })
            : json({ error: 'invalid_grant' }, 400)
        if (p === '/api/v2/instance')
          return json({
            version: '3.5.3 (compatible; Pixelfed 0.16.0)',
            configuration: {
              statuses: { max_characters: 2000, max_media_attachments: 20 },
              media_attachments: {
                image_size_limit: 15360000,
                image_matrix_limit: 2073600,
                video_size_limit: 15360000,
                video_matrix_limit: 2073600,
              },
            },
          })
        if (req.headers.get('authorization') !== 'Bearer pixel-token')
          return json({ error: 'Unauthenticated.' }, 401)
        if (p === '/api/v1/accounts/verify_credentials')
          return json({
            id: '9',
            username: 'ana',
            acct: 'ana',
            display_name: 'Ana',
            followers_count: 40,
          })
        if (p === '/api/v2/media') {
          const id = String(500 + ++seq)
          const type = String(body?.file ?? '').includes('.mp4') ? 'video' : 'image'
          state.pixelMedia[id] = { ...body, id, type }
          return json({ id, type, url: null }, 202)
        }
        const file = p.match(/^\/api\/v1\/media\/(\d+)$/)
        if (file) return json({ id: file[1], url: `https://pixels.example/storage/${file[1]}` })
        if (p === '/api/v1/statuses') {
          if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405)
          if (!body.media_ids?.length && !body.in_reply_to_id)
            return json({ error: 'Empty statuses are not allowed' }, 403)
          const id = String(9000 + ++seq)
          // What follows a "<" is a tag to it.
          const text = String(body.status ?? '').replace(/<\S[^>]*(>|$)/g, '')
          const post = {
            id,
            url: `https://pixels.example/p/ana/${id}`,
            created_at: new Date().toISOString(),
            content: text.replace('<', '&lt;').replaceAll('\n', '<br />'),
            // The warning only with this.
            sensitive: !!body.sensitive,
            spoiler_text: body.sensitive ? (body.spoiler_text ?? '') : '',
            in_reply_to_id: body.in_reply_to_id ?? null,
            media_attachments: (body.media_ids ?? []).map((id: string) => ({
              id,
              type: state.pixelMedia[id].type,
              preview_url: `https://files.example/avatars/${id}.png`,
            })),
            reblog: null,
            visibility: 'public',
            favourites_count: 3,
            reblogs_count: 1,
            replies_count: 2,
          }
          state.pixelPosts.unshift(post)
          return json(post)
        }
        if (p === '/api/v1/accounts/9/statuses')
          return json(
            state.pixelPosts.filter(
              (x) =>
                !(u.searchParams.get('exclude_replies') === 'true' && x.in_reply_to_id) &&
                !(u.searchParams.get('only_media') === 'true' && !x.media_attachments.length),
            ),
          )
        if (p === '/api/v1/notifications') return json(state.pixelNotifications)
        const at = p.match(/^\/api\/v1\/statuses\/(\w+)(\/(?:un)?favourite|\/reblog)?$/)
        const post = at && state.pixelPosts.find((x) => x.id === at[1])
        if (at?.[2]) return json({ id: at[1] })
        if (!post) return json({ error: 'Record not found' }, 404)
        if (req.method === 'DELETE') state.pixelPosts = state.pixelPosts.filter((x) => x !== post)
        if (req.method === 'PUT') post.content = body.status
        return json(post)
      }

      // Threads
      if (host === 'graph.threads.net') {
        if (p === '/oauth/access_token' && req.method === 'GET')
          return u.searchParams.get('client_secret') === 'wrong'
            ? json({ error: { message: 'Invalid client_id: 1234567890', code: 1 } }, 400)
            : json({ access_token: 'TH|1|2', token_type: 'bearer' })
        if (p === '/oauth/access_token')
          return body?.code === 'good-code' && body?.client_secret === 'th-secret'
            ? json({ access_token: 'th-short', user_id: '77' })
            : json({ error: { message: 'Invalid code', code: 100 } }, 400)
        if (p === '/access_token')
          return u.searchParams.get('access_token') === 'th-short'
            ? json({ access_token: 'th-long', token_type: 'bearer', expires_in: 5184000 })
            : json({ error: { message: 'Invalid token', code: 190 } }, 400)
        const auth = (req.headers.get('authorization') ?? '').replace(/^Bearer /, '')
        if (p === '/refresh_access_token') {
          if (!state.thTokens.has(u.searchParams.get('access_token') ?? ''))
            return json({ error: { message: 'Session expired', code: 190 } }, 400)
          state.thTokens.add(`th-long${++seq}`)
          return json({ access_token: `th-long${seq}`, expires_in: 5184000 })
        }
        if (!state.thTokens.has(auth))
          return json({ error: { message: 'Invalid OAuth access token', code: 190 } }, 400)
        if (p === '/v1.0/me')
          return json({
            id: '77',
            username: state.thName,
            name: 'Me on Threads',
            threads_profile_picture_url: 'https://files.example/avatars/threads.jpg',
          })
        if (req.method === 'DELETE') return json({ success: true, deleted_id: p.split('/').pop() })
        if (p === '/v1.0/77/threads' && req.method === 'POST') {
          // A video in a carousel must be processed first.
          const items = String(body.children ?? '').split(',')
          if (
            items.some((x) => state.thContainers[x]?.video_url && state.thContainers[x].checks < 2)
          )
            return json({ error: { message: 'Invalid parameter', code: 100 } }, 400)
          if (body.link_attachment?.endsWith('/noquotes') || body.quote_post_id === 'noquotes')
            return json({ error: { message: 'You cannot quote this post', code: 100 } }, 400)
          if (body.crossreshare_to_ig && state.thNoInstagram)
            return json({ error: { message: 'No linked Instagram account', code: 100 } }, 400)
          const id = `tc${++seq}`
          state.thContainers[id] = { ...body, checks: 0 }
          return json({ id })
        }
        if (p.endsWith('/manage_reply')) {
          // Only a reply straight under a post: one deeper goes with it.
          if (p.split('/')[2] === 'deeper')
            return json({ error: { message: 'Unsupported request', code: 100 } }, 400)
          return json({ success: true })
        }
        if (p.endsWith('/repost')) {
          state.reposts.add(`threads ${p.split('/')[2]}`)
          return json({ id: 'rp1' })
        }
        if (p === '/v1.0/77/threads_publish') {
          const id = `th${++seq}`
          state.thPosts.unshift({ id, container: body.creation_id, at: Date.now() })
          return json({ id, crossreshare_to_ig_status: state.thStory })
        }
        if (p === '/v1.0/me/threads' || p === '/v1.0/me/replies') {
          const replies = p.endsWith('/replies')
          return json({
            data: page(
              (state.behind ? [] : state.thPosts).filter(
                (x) => !!state.thContainers[x.container]?.reply_to_id === replies,
              ),
            ).map((x) => ({
              id: x.id,
              text: state.thContainers[x.container]?.text,
              timestamp: metaTime(x.at),
              media_type: x.container === 'reposted' ? 'REPOST_FACADE' : 'TEXT_POST',
            })),
          })
        }
        const conv = p.match(/^\/v1\.0\/(\w+)\/conversation$/)
        if (conv) {
          // Stored oldest first; Threads pages 25 at a time, newest first unless reverse=false.
          // A renamed account's own answers carry its new name, the old ones too.
          const all = (state.thReplies[conv[1]] ?? []).map((r) =>
            r.username === 'me.threads' ? { ...r, username: state.thName } : r,
          )
          const order = u.searchParams.get('reverse') === 'false' ? all : all.toReversed()
          const from = Number(u.searchParams.get('after') ?? 0)
          const more = from + 25 < order.length
          return json({
            data: order.slice(from, from + 25),
            ...(more && { paging: { cursors: { after: String(from + 25) }, next: 'more' } }),
          })
        }
        if (whoFollows(u)) return json(whoFollows(u))
        if (p.endsWith('/threads_insights'))
          return json({
            data: [{ name: 'followers_count', total_value: { value: state.followers } }],
          })
        const ins = p.match(/^\/v1\.0\/(\w+)\/insights$/)
        if (ins)
          return json({
            data: Object.entries({ views: 120, likes: 6, replies: 2, reposts: 1, quotes: 1 })
              .filter(([k]) => (u.searchParams.get('metric') ?? '').includes(k))
              .map(([name, value]) => ({ name, values: [{ value }] })),
          })
        const one = p.match(/^\/v1\.0\/(\w+)$/)
        if (one && state.thContainers[one[1]]) {
          // Like Threads: a video is still processing the first time it is asked about.
          const c = state.thContainers[one[1]]
          const busy = c.media_type === 'VIDEO' && c.checks++ === 0
          const out = state.thPosts.some((x) => x.container === one[1])
          return json({
            id: one[1],
            status: busy ? 'IN_PROGRESS' : out ? 'PUBLISHED' : 'FINISHED',
          })
        }
        if (one && state.thPosts.some((x) => x.id === one[1]))
          return json({
            permalink: `https://www.threads.net/@me.threads/post/${one[1]}`,
            poll_attachment: {
              total_votes: 4,
              option_a_votes_percentage: 0.75,
              option_b_votes_percentage: 0.25,
            },
          })
      }

      // Instagram
      if (host === 'api.instagram.com' && p === '/oauth/access_token')
        return body?.code === 'good-code' && body?.client_secret === 'ig-secret'
          ? json({ data: [{ access_token: 'ig-short', user_id: '88', permissions: '' }] })
          : json(
              {
                error_type: 'OAuthException',
                code: 400,
                error_message: 'Matching code was not found or was already used',
              },
              400,
            )
      if (host === 'graph.instagram.com') {
        if (p === '/access_token')
          return u.searchParams.get('access_token') === 'ig-short'
            ? json({ access_token: 'ig-long', token_type: 'bearer', expires_in: 5184000 })
            : json({ error: { message: 'Invalid token', code: 190 } }, 400)
        if (p === '/refresh_access_token') {
          if (!state.igTokens.has(u.searchParams.get('access_token') ?? ''))
            return json({ error: { message: 'Session expired', code: 190 } }, 400)
          state.igTokens.add(`ig-long${++seq}`)
          return json({ access_token: `ig-long${seq}`, expires_in: 5184000 })
        }
        const auth = (req.headers.get('authorization') ?? '').replace(/^Bearer /, '')
        if (!state.igTokens.has(auth))
          return json({ error: { message: 'Invalid OAuth access token', code: 190 } }, 400)
        if (p === '/v26.0/me')
          return json({
            data: [
              {
                user_id: '88',
                username: 'me.insta',
                name: 'Me on Instagram',
                profile_picture_url: 'https://files.example/avatars/instagram.jpg',
              },
            ],
          })
        if (p === '/v26.0/88/media' && req.method === 'POST') {
          // As the real API: a carousel holds at most 20 items.
          const items = String(body.children ?? '').split(',')
          // A video in it must be processed first.
          const early = items.some(
            (x) => state.igContainers[x]?.video_url && state.igContainers[x].checks < 2,
          )
          if (items.length > 20 || early)
            return json({ error: { message: 'Invalid parameter', code: 100 } }, 400)
          // It names nobody, and only a whole post takes them.
          const invited: string[] = JSON.parse(body.collaborators ?? '[]')
          if (
            invited.some((x) => x.startsWith('@') || x === 'nobody.here') ||
            (invited.length && body.is_carousel_item)
          )
            return json({ error: { message: 'Invalid user id', code: 110 } }, 400)
          // People are tagged at a place on a photo, and at none on a video of the feed.
          const tagged: any[] = JSON.parse(body.user_tags ?? '[]')
          const placed = body.image_url || body.media_type === 'STORIES'
          if (
            (tagged.length && body.children) ||
            tagged.some((x) => (x.x === undefined) === !!placed || x.username === 'nobody.here')
          )
            return json({ error: { message: 'Invalid user id', code: 110 } }, 400)
          const id = `ic${++seq}`
          state.igContainers[id] = { ...body, checks: 0 }
          return json({ id })
        }
        // Stories are not among the posts, as on Instagram.
        const isStory = (x: { container: string }) =>
          state.igContainers[x.container]?.media_type === 'STORIES'
        if (p === '/v26.0/88/stories')
          return json({
            data: state.igPosts
              .filter(isStory)
              .map((x) => ({ id: x.id, timestamp: metaTime(x.at) })),
          })
        if (p === '/v26.0/88/media')
          return json({
            data: (state.behind ? [] : page(state.igPosts.filter((x) => !isStory(x)))).map((x) => ({
              id: x.id,
              caption: state.igContainers[x.container]?.caption,
              timestamp: metaTime(x.at),
              comments_count: (state.igComments[x.id] ?? []).reduce(
                (n, c) => n + 1 + (c.replies?.data.length ?? 0),
                0,
              ),
            })),
          })
        if (/\/ig\d+$/.test(p) && req.method === 'POST' && body.comment_enabled)
          return json({ success: true })
        if (p === '/v26.0/88/media_publish') {
          const id = `ig${++seq}`
          state.igPosts.unshift({ id, container: body.creation_id, at: Date.now() })
          return json({ id, config_issue: state.igIssue })
        }
        if (/\/igc\d+$/.test(p) && req.method === 'DELETE') return json({ success: true })
        const comments = p.match(/^\/v26\.0\/(\w+)\/(comments|replies)$/)
        if (comments && req.method === 'POST') return json({ id: `igc${++seq}` })
        if (comments) {
          // Newest first, at most `limit` (50) a page.
          const all = state.igComments[comments[1]] ?? []
          const n = Number(u.searchParams.get('limit') ?? 50)
          const from = Number(u.searchParams.get('after') ?? 0)
          return json({
            data: all.slice(from, from + n),
            ...(from + n < all.length && {
              paging: { cursors: { after: String(from + n) }, next: 'more' },
            }),
          })
        }
        if (u.searchParams.get('fields') === 'followers_count')
          return json({ id: p.split('/').pop(), followers_count: state.followers })
        if (onlineFollowers(u)) return json(onlineFollowers(u))
        if (whoFollows(u)) return json(whoFollows(u))
        const ins = p.match(/^\/v26\.0\/(\w+)\/insights$/)
        if (ins && notWatched(u)) return json(notWatched(u), 400)
        if (ins)
          return json({
            data: Object.entries({
              views: 300,
              likes: 12,
              comments: 3,
              replies: 3,
              shares: 2,
              saved: state.saves,
              ...state.igWatched,
            })
              .filter(([k]) => (u.searchParams.get('metric') ?? '').includes(k))
              .map(([name, value]) => ({ name, values: [{ value }] })),
          })
        const one = p.match(/^\/v26\.0\/(\w+)$/)
        if (one && state.igContainers[one[1]]) {
          // Like Instagram: a video is still processing the first time it is asked about.
          const c = state.igContainers[one[1]]
          const busy = !!c.video_url && c.checks++ === 0
          const out = state.igPosts.some((x) => x.container === one[1])
          return json({
            id: one[1],
            status_code: busy ? 'IN_PROGRESS' : out && !state.igStale ? 'PUBLISHED' : 'FINISHED',
            ...state.igStatus,
          })
        }
        if (one && state.igPosts.some((x) => x.id === one[1]))
          return json({
            permalink: `https://www.instagram.com/p/${one[1]}/`,
            copyright_check_information: state.metaCopyright,
          })
      }

      // YouTube
      if (host === 'accounts.google.com')
        return notTold
          ? new Response(null, {
              status: 302,
              headers: {
                location:
                  'https://accounts.google.com/signin/oauth/error?authError=ChVyZWRpcmVjdF91cmlfbWlzbWF0Y2ggkAMyAggB&flowName=GeneralOAuthFlow',
              },
            })
          : new Response('Sign in with Google')
      // A blog at WordPress.com says so, like any WordPress website.
      if (host === 'ana.wordpress.example')
        return new Response('<h1>Ana bakes</h1>', {
          headers: {
            link: '<https://public-api.wordpress.com/wp-json/?rest_route=/sites/77>; rel="https://api.w.org/"',
          },
        })
      if (host === 'public-api.wordpress.com' && !p.startsWith('/wp/v2/')) {
        const no = (status: number, error: string, message: string) =>
          json({ error, message }, status)
        if (p === '/oauth2/token') {
          if (body.client_id !== 'wc-app' || body.client_secret !== 'wc-secret')
            return json({ error: 'invalid_client', error_description: 'Unknown client_id.' }, 400)
          if (body.code !== 'good-code')
            return json({ error: 'invalid_grant', error_description: 'Invalid code.' }, 400)
          const blog = { blog_id: '77', blog_url: 'https://ana.wordpress.example' }
          return json({ access_token: 'wc-token', token_type: 'bearer', scope: '', ...blog })
        }
        const { wp } = state
        if (wp.out || req.headers.get('authorization') !== 'Bearer wc-token')
          return no(401, 'invalid_token', 'The OAuth2 token is invalid.')
        const [, , , , blog, what, id, one] = p.split('/')
        if (blog !== '77') return no(403, 'unauthorized', 'User cannot access this blog.')
        if (!what)
          return json({
            name: 'Ana bakes',
            URL: 'https://ana.wordpress.example',
            icon: { img: 'https://ana.wordpress.example/icon.png' },
            capabilities: wp.can,
            subscribers_count: 412,
          })
        if (what === 'stats' && id === 'post')
          return !wp.can.view_stats
            ? no(403, 'unauthorized', 'user cannot view stats')
            : json({ views: 90 + Number(one) })
        if (!wp.posts.some((x) => String(x.id) === id))
          return no(404, 'unknown_post', 'Unknown post')
        const its = wp.comments.filter((x) => String(x.post) === id && x.status === 'approved')
        return json({ like_count: 6, discussion: { comment_count: its.length } })
      }
      if (host === 'blog.example' || host === 'public-api.wordpress.com') {
        const { wp } = state
        const root = `https://${host}/${wp.plain ? 'index.php?rest_route=/' : 'wp-json/'}`
        const q = u.searchParams
        const hosted = host !== 'blog.example'
        const path = wp.plain
          ? q.get('rest_route')
          : p.replace('/wp-json', '').replace('/sites/77', '')
        if (p === '/')
          return new Response('<h1>Ana bakes</h1>', {
            headers: { link: `<${root}>; rel="https://api.w.org/"` },
          })
        const no = (status: number, code: string, message: string, data = {}) =>
          json({ code, message, data: { status, ...data } }, status)
        if (path === '/') return json({ name: 'Ana &amp; bakes', site_icon_url: '' })
        const [, , , what, id] = path?.split('/') ?? []
        const key = Buffer.from('ana:abcdEFGHijklMNOPqrstUVWX').toString('base64')
        if (
          wp.out ||
          req.headers.get('authorization') !== (hosted ? 'Bearer wc-token' : `Basic ${key}`)
        )
          return no(401, 'rest_not_logged_in', 'You are not currently logged in.')
        if (what === 'users') return json({ id: 2, name: 'Ana', capabilities: wp.can })
        if (what === 'media') {
          const name = /filename="([^"]+)"/.exec(req.headers.get('content-disposition')!)![1]
          const one = {
            id: 500 + wp.media.length,
            name: Buffer.from(name, 'latin1').toString(),
            type: req.headers.get('content-type'),
            alt: q.get('alt_text'),
          }
          wp.media.push(one)
          return json({ id: one.id, source_url: `https://${host}/files/${one.id}` }, 201)
        }
        if (what === 'categories')
          return json([
            { id: 1, name: 'Uncategorized' },
            { id: 4, name: 'Bread &amp; Butter' },
          ])
        if (what === 'tags') {
          const at = wp.tags.indexOf(body.name)
          if (at >= 0) return no(400, 'term_exists', 'Exists already.', { term_id: at + 1 })
          return json({ id: wp.tags.push(body.name) }, 201)
        }
        if (what === 'comments') {
          if (!wp.can.moderate_comments && (q.has('status') || body?.status))
            return no(403, 'rest_forbidden_param', 'Query parameter not permitted: status')
          if (req.method === 'GET') {
            const all = wp.comments.filter(
              (x) =>
                (q.get('status') === 'all' || x.status === 'approved') &&
                (!q.has('post') || q.get('post') === String(x.post)) &&
                (!q.has('after') || `${x.date_gmt}Z` > q.get('after')!),
            )
            return Response.json(all, { headers: { 'x-wp-total': String(all.length) } })
          }
          if (!id) return json(wp.say(body.post, body.content, 'ana', body.parent, 'approved'), 201)
          const one = wp.comments.find((x) => x.id === Number(id))
          if (!one) return no(404, 'rest_comment_invalid_id', 'Invalid comment ID.')
          if (req.method === 'DELETE') wp.comments.splice(wp.comments.indexOf(one), 1)
          else Object.assign(one, body)
          return json(one)
        }
        if (what !== 'posts') return no(404, 'rest_no_route', 'No route was found.')
        const raw = ({ title, content, ...x }: any) => ({
          ...x,
          ...(title && { title: { raw: title } }),
          ...(content !== undefined && {
            content: { raw: content },
            excerpt: { rendered: `<p>${content.replace(/<[^>]+>/g, '').trim()}</p>\n` },
          }),
        })
        if (!id && req.method === 'POST') {
          const n = 1 + (wp.posts[0]?.id ?? 10)
          const link = `https://${hosted ? 'ana.wordpress.example' : host}/?p=${n}`
          const date_gmt = new Date().toISOString().slice(0, 19)
          wp.posts.unshift({ id: n, link, date_gmt, ...raw(body) })
          return json(wp.posts[0], 201)
        }
        if (!id)
          return json(
            wp.posts.filter((x) => x.status === 'publish' && `${x.date_gmt}Z` > q.get('after')!),
          )
        const one = wp.posts.find((x) => x.id === Number(id))
        if (!one) return no(404, 'rest_post_invalid_id', 'Invalid post ID.')
        if (req.method === 'DELETE') {
          if (one.status === 'trash') return no(410, 'rest_already_trashed', 'Already deleted.')
          one.status = 'trash'
        } else if (req.method === 'POST') Object.assign(one, raw(body))
        return json(one)
      }
      if (host === 'blossom.primal.net' || host === 'files.nostr.example') {
        const { files } = state.nostr
        const [, token] = /^Nostr ([\w-]+)$/.exec(req.headers.get('authorization') ?? '') ?? []
        const pass = JSON.parse(Buffer.from(token ?? 'e30', 'base64url').toString())
        const bytes: Uint8Array = body
        const sha = new Bun.CryptoHasher('sha256').update(bytes).digest('hex')
        const has = (tag: string, value: string) =>
          pass.tags?.some((t: string[]) => t[0] === tag && t[1] === value)
        if (!pass.sig || !verifyEvent(pass) || !has('t', 'upload') || !has('x', sha))
          return new Response('', { status: 401, headers: { 'x-reason': 'Not signed' } })
        const type = req.headers.get('content-type')!
        files.push({ sha, type, size: bytes.length })
        const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'video/mp4': 'mp4' }[type]
        return json(
          { url: `https://${host}/${sha}.${ext}`, sha256: sha, size: bytes.length, type },
          201,
        )
      }
      if (host === 'api.tumblr.com') {
        const { tb } = state
        const yes = (response: any, status = 200) =>
          json({ meta: { status, msg: 'OK' }, response }, status)
        const no = (status: number, code: number, detail: string) =>
          json({ meta: { status, msg: detail }, response: [], errors: [{ code, detail }] }, status)
        if (p === '/v2/oauth2/token') {
          if (body.client_id !== 'tb-app' || body.client_secret !== 'tb-secret')
            return json({ error: 'invalid_client' }, 401)
          if (body.grant_type === 'client_credentials') return json({ access_token: 'app' })
          const good =
            body.grant_type === 'refresh_token'
              ? body.refresh_token === `tb-again-${tb.given}`
              : body.code === 'good-code'
          if (!good) return json({ error: 'invalid_grant' }, 400)
          const n = ++tb.given
          return json({
            access_token: `tb-token-${n}`,
            refresh_token: `tb-again-${n}`,
            expires_in: 2520,
            token_type: 'bearer',
          })
        }
        if (/\/avatar\//.test(p)) return png()
        if (req.headers.get('authorization') !== `Bearer tb-token-${tb.given}`)
          return no(401, 1016, 'Unable to authorize')
        const all = [
          { uuid: 't:cakes', name: 'cakes', title: 'Cakes', primary: false, followers: 7 },
          { uuid: 't:breads', name: 'breads', title: 'Bread & co', primary: true, followers: 31 },
        ].map((b) => ({ ...b, url: `https://www.tumblr.com/${b.name}` }))
        if (p === '/v2/user/info') return yes({ user: { name: 'breads', blogs: all } })
        if (p === '/v2/tagged') return yes(tb.tagged[u.searchParams.get('tag')!] ?? [])
        const [, , , who, what, id] = p.split('/')
        if (what === 'info')
          return who === 'millers'
            ? yes({ blog: { uuid: 't:millers', name: who, url: 'https://www.tumblr.com/millers' } })
            : no(404, 0, 'Not Found')
        const blog = all.find((b) => b.uuid === decodeURIComponent(who))
        if (!blog) return no(404, 0, 'Not Found')
        const its = tb.posts.filter((x) => x.blog === blog.name)
        const one = its.find((x) => x.id_string === (body?.id ?? id ?? u.searchParams.get('id')))
        if (what === 'notifications') {
          const types = Object.entries(Object.fromEntries(u.searchParams))
            .filter(([k]) => k.startsWith('types'))
            .map(([, v]) => v)
          const before = Number(u.searchParams.get('before') ?? Infinity)
          const list = tb.activity.filter((x) => types.includes(x.type) && x.timestamp < before)
          return yes({ notifications: list.slice(0, 20) })
        }
        if (what === 'posts' && !id && req.method === 'GET') {
          const from = Number(u.searchParams.get('offset') ?? 0)
          const old = u.searchParams.get('npf') !== 'true' && { content: [] }
          const list = its.slice(from, from + 20).map((x) => ({ ...x, ...old }))
          return yes({ posts: list, total_posts: its.length })
        }
        if ((id || what !== 'posts') && !one) return no(404, 0, 'Not Found')
        if (what === 'notes') return yes({ notes: [], ...one.notes })
        if (what === 'post') {
          tb.posts = tb.posts.filter((x) => x !== one)
          return yes({ id: one.id_string })
        }
        if (req.method === 'GET') return yes(one)
        const said = body.json ? JSON.parse(body.json) : body
        for (const b of said.content) {
          const length = Array.from(b.text ?? '').length
          if (b.type === 'text' && (!length || length > 4096)) return no(400, 8001, 'Bad text')
          for (const f of b.formatting ?? [])
            if (f.start < 0 || f.end > length || f.start >= f.end)
              return no(400, 8001, 'Bad formatting')
          if (b.type !== 'image' && b.type !== 'video') continue
          const media = b.type === 'image' ? b.media[0] : b.media
          if (!media) continue
          if (media.identifier) {
            if (!body[media.identifier]) return no(400, 8005, 'No such file')
            const made = { type: media.type, url: `https://64.media.tumblr.com/${++seq}` }
            b.media = b.type === 'image' ? [made] : made
            if (b.type === 'video') b.provider = 'tumblr'
          } else if (!media.url) return no(400, 8001, 'Bad media')
        }
        if (said.parent_post_id && said.reblog_key !== `key-${said.parent_post_id}`)
          return no(400, 8002, 'Bad reblog key')
        const now = { ...said, tags: (said.tags ?? '').split(',').filter(Boolean) }
        if (one) return yes(Object.assign(one, now))
        const n = `79000000000000${++seq}`
        tb.posts.unshift({
          ...now,
          id: Number(n),
          id_string: n,
          blog: blog.name,
          tumblelog_uuid: blog.uuid,
          reblog_key: `key-${n}`,
          timestamp: Math.floor(Date.now() / 1000),
          post_url: `https://www.tumblr.com/${blog.name}/${n}`,
          notes: { total_notes: 0, total_likes: 0, total_reblogs: 0 },
        })
        return yes({ id: n }, 201)
      }
      if (host === 'api.buttondown.com') {
        const { bd } = state
        const no = (status: number, code: string, detail: string) => json({ code, detail }, status)
        const [, , what, id, more] = p.split('/')
        if (req.headers.get('authorization') !== 'Token bd-key')
          return no(401, 'invalid_token', 'Invalid token.')
        if (what === 'newsletters') {
          const one = { id: 'news_2', api_key: null, archive_visibility: 'enabled' }
          const its = { id: 'news_1', api_key: 'bd-key', archive_visibility: bd.archive }
          return json({
            results: [
              { ...one, name: 'Cake letter', username: 'cakes' },
              { ...its, name: 'Bread letter', username: 'breads' },
            ],
          })
        }
        if (what === 'images') {
          const [, name] = /^<file (.*) \d+>$/.exec(body.image)!
          return json({ id: 'img_1', image: `https://assets.buttondown.email/${name}` }, 201)
        }
        if (what === 'subscribers')
          return json({
            results: [],
            count: u.searchParams.getAll('type').includes('regular') ? 40 : 99,
          })
        const one = bd.emails.find((x) => x.id === id)
        if (id && !one) return no(404, 'not_found', 'Not found.')
        if (more === 'analytics') return json(one.analytics)
        if (req.method === 'PATCH') {
          if (one.status !== 'draft') return no(400, 'status_invalid', 'It is not a draft.')
          return json(Object.assign(one, body, { publish_date: new Date().toISOString() }))
        }
        if (req.method === 'DELETE') {
          bd.emails = bd.emails.filter((x) => x !== one)
          return new Response(null, { status: 204 })
        }
        if (one) return json(one)
        if (req.method === 'GET') {
          const from = 100 * (Number(u.searchParams.get('page') ?? 1) - 1)
          const next = bd.emails.length > from + 100 ? 'https://api.buttondown.com/more' : null
          return json({ results: bd.emails.slice(from, from + 100), next })
        }
        const n = ++seq
        const made = {
          ...body,
          id: `em_${n}`,
          creation_date: new Date().toISOString(),
          publish_date: null,
          archival_mode: 'enabled',
          absolute_url: `https://buttondown.com/breads/archive/${n}/`,
          analytics: { recipients: 40, opens: 0, clicks: 0, replies: 0, comments: 0 },
        }
        bd.emails.unshift(made)
        return json(made, 201)
      }
      if (host === 'lists.example') {
        const { lm } = state
        const no = (status: number, message: string) => json({ message }, status)
        const [, , what, id, act] = p.split('/')
        if (what === 'public') return json({ data: { results: [] } })
        if (req.headers.get('authorization') !== 'token wingpost:lm-token')
          return no(403, 'invalid API credentials')
        if (what === 'config') return json({ data: { root_url: lm.root } })
        if (what === 'media') {
          const [, name] = /^<file (.*) \d+>$/.exec(body.file)!
          return json({ data: { url: `${lm.root}/uploads/${name}` } })
        }
        if (what === 'lists') {
          const all = lm.lists.map((x) => ({
            ...x,
            subscriber_statuses: { confirmed: 40, unconfirmed: 5, unsubscribed: 3 },
          }))
          if (!id) return json({ data: { results: all } })
          return json({ data: all.find((x) => String(x.id) === id) })
        }
        const one = lm.campaigns.find((x) => String(x.id) === id)
        if (id && !one) return no(400, 'Campaign not found')
        if (act === 'status') {
          if (one.status !== 'draft')
            return no(400, 'Only paused campaigns and drafts can be started.')
          // It starts a moment later, and says so only then.
          return json({ data: Object.assign(one, { status: 'running', sent: 0, to_send: 40 }) })
        }
        if (req.method === 'DELETE') {
          lm.campaigns = lm.campaigns.filter((x) => x !== one)
          return json({ data: true })
        }
        if (one) return json({ data: one })
        if (req.method === 'GET') {
          const from = 100 * (Number(u.searchParams.get('page') ?? 1) - 1)
          return json({ data: { results: lm.campaigns.slice(from, from + 100) } })
        }
        const now = new Date().toISOString()
        const made = {
          ...body,
          id: ++seq,
          uuid: crypto.randomUUID(),
          lists: body.lists.map((x: number) => ({ id: x })),
          status: 'draft',
          started_at: null,
          created_at: now,
          updated_at: now,
          archive_slug: null,
          views: 0,
          clicks: 0,
          sent: 0,
          to_send: 0,
        }
        lm.campaigns.unshift(made)
        return json({ data: made })
      }
      if (host === 'dev.to') {
        const { dev } = state
        const no = (status: number, error: string) => json({ error, status }, status)
        if (req.headers.get('api-key') !== 'dev-key') return no(401, 'unauthorized')
        const [, , what, id] = p.split('/')
        if (what === 'users')
          return json({ id: 7, name: 'Ana', username: 'ana', email: 'ana@mail.example' })
        if (what === 'comments')
          return json(dev.comments.filter((x) => String(x.on) === u.searchParams.get('a_id')))
        if (id === 'me')
          return json(
            dev.articles
              .filter((x) => x.published)
              .slice(0, Number(u.searchParams.get('per_page'))),
          )
        const one = dev.articles.find((x) => String(x.id) === id)
        if (id && !one) return no(404, 'not found')
        if (req.method === 'GET') return one.published ? json(one) : no(404, 'not found')
        const { article } = body
        if (article.tags?.length > 4) return no(422, 'Tag list exceed the maximum of 4 tags')
        if (article.tags?.some((x: string) => /[^\p{L}\p{M}\p{N}]/u.test(x)))
          return no(422, 'Tag contains non-alphanumeric or prohibited unicode characters')
        if (one) return json(Object.assign(one, article))
        const made = {
          id: 100 + dev.articles.length,
          url: `https://dev.to/ana/a${dev.articles.length}`,
          published_at: new Date(Date.now() + dev.articles.length).toISOString(),
          page_views_count: 0,
          public_reactions_count: 0,
          comments_count: 0,
          cover_image: article.main_image ?? null,
          description: article.body_markdown.slice(0, 80),
          ...article,
        }
        dev.articles.unshift(made)
        return json(made, 201)
      }
      if (host === 'www.ghost.example')
        return Response.redirect(`https://ghost.example${p}${u.search}`, 301)
      if (host === 'ghost.example') {
        const { gh } = state
        const q = u.searchParams
        const [, , , , what, id] = p.split('/')
        if (!p.startsWith('/ghost/api/admin/')) return new Response('<h1>Ana bakes</h1>')
        const no = (status: number, message: string) => json({ errors: [{ message }] }, status)
        if (what === 'site') return json({ site: { title: 'Ana bakes', icon: null, logo: null } })
        const [head, said, by] = (req.headers.get('authorization') ?? '').slice(6).split('.')
        const right = new Bun.CryptoHasher('sha256', Buffer.from(GHOST_KEY.split(':')[1], 'hex'))
          .update(`${head}.${said}`)
          .digest('base64url')
        const about = JSON.parse(Buffer.from(said ?? '', 'base64url').toString() || '{}')
        if (by !== right || about.aud !== '/admin/' || about.exp * 1000 < Date.now())
          return no(401, 'Invalid token: invalid signature')
        if (what === 'users')
          return json({
            users: [
              { name: 'Bo', email: 'bo@ghost.example', roles: [{ name: 'Editor' }] },
              { name: 'Ana', email: 'ana@ghost.example', roles: [{ name: 'Owner' }] },
            ],
          })
        if (what === 'images' || what === 'media') {
          gh.files.push({ to: what, file: body.file })
          return json(
            { [what]: [{ url: `https://${host}/content/${what}/${gh.files.length}` }] },
            201,
          )
        }
        if (what === 'config')
          return json({ config: { mailgunIsConfigured: gh.mail === 'config' } })
        if (what === 'settings') {
          const value = gh.mail === 'settings' ? 'mail.ghost.example' : null
          const keys = ['title', 'mailgun_domain', 'mailgun_api_key']
          return json({ settings: keys.map((key) => ({ key, value })) })
        }
        if (what === 'newsletters')
          return json({
            newsletters: [
              { name: 'Ana bakes', slug: 'default-newsletter' },
              { name: 'Bread & Butter', slug: 'bread-butter' },
            ],
          })
        if (what === 'oembed')
          return /youtube/.test(q.get('url')!)
            ? json({ html: '<iframe src="https://www.youtube.com/embed/loaf"></iframe>' })
            : no(422, 'Validation error, cannot read oembed.')
        if (what === 'members') {
          if (req.method === 'POST')
            gh.members.push({ ...body.members[0], id: `m${gh.members.length + 1}` })
          const all = gh.members.filter(
            (x) => req.method === 'POST' || q.get('filter') === `email:'${x.email}'`,
          )
          return json({ members: all.slice(-1) }, req.method === 'POST' ? 201 : 200)
        }
        if (what === 'comments') {
          if (gh.old) return no(403, 'API tokens do not have permission to access this endpoint')
          if (req.method === 'POST') {
            const { post_id, member_id, html, parent_id } = body.comments[0]
            const member = gh.members.find((x) => x.id === member_id)
            const post = gh.posts.find((x) => x.id === post_id)
            return json({ comments: [gh.say(post, member, html, parent_id)] }, 201)
          }
          if (id) {
            const one = gh.comments.find((x) => x.id === id)
            Object.assign(one, body.comments[0])
            return json({ comments: [one] })
          }
          const of = /post_id:'(.+)'/.exec(q.get('filter') ?? '')?.[1]
          const all = gh.comments.filter((x) => x.status !== 'deleted' && (!of || x.post.id === of))
          const end = Number(q.get('page') ?? 1) * Number(q.get('limit'))
          return json({
            comments: all.slice(end - Number(q.get('limit')), end),
            meta: { pagination: { total: all.length, next: end < all.length ? 2 : null } },
          })
        }
        if (what !== 'posts') return no(404, 'Resource not found')
        const one = gh.posts.find((x) => x.id === id)
        if (id && !one) return no(404, 'Resource not found error, cannot read post.')
        if (req.method === 'DELETE') {
          gh.posts.splice(gh.posts.indexOf(one), 1)
          return new Response(null, { status: 204 })
        }
        if (req.method === 'GET')
          return json({ posts: one ? [one] : gh.posts.filter((x) => x.status === 'published') })
        const { tags, updated_at, ...x } = body.posts[0]
        if (one && updated_at !== one.updated_at)
          return no(409, 'Saving failed! Someone else is editing this post.')
        const now = new Date(Date.now() + gh.posts.length).toISOString()
        const kept = { ...x, ...(tags && { tags: tags.map((name: string) => ({ name })) }) }
        if (x.html) kept.excerpt = x.html.replace(/<[^>]+>/g, '')
        // Only a draft that is published now is emailed.
        if (one?.status === 'draft' && x.status === 'published' && q.get('newsletter'))
          kept.email = { ...gh.email, to: q.get('newsletter'), of: q.get('email_segment') }
        if (one) return json({ posts: [Object.assign(one, kept, { updated_at: now })] })
        const n = `p${gh.posts.length + 1}`
        gh.posts.unshift({
          id: n,
          url: `https://${host}/${n}/`,
          published_at: now,
          updated_at: now,
          ...kept,
        })
        return json({ posts: [gh.posts[0]] }, 201)
      }
      if (host === 'tube.example') {
        const no = (status: number, detail: string, code?: string) =>
          json({ type: 'about:blank', title: 'Error', detail, status, code }, status)
        const { pt } = state
        const api = p.replace('/api/v1/', '')
        const q = u.searchParams
        const client = { client_id: 'tube-client', client_secret: 'tube-secret' }
        if (api === 'oauth-clients/local') return json(client)
        if (api === 'users/token') {
          if (body.client_secret !== client.client_secret)
            return no(400, 'Invalid client: client is invalid', 'invalid_client')
          if (body.grant_type === 'password') {
            if (body.username !== 'ana' || body.password !== 'rye  and spelt')
              return no(400, 'Invalid grant: user credentials are invalid', 'invalid_grant')
            const code = req.headers.get('x-peertube-otp')
            if (pt.code && !code) return no(401, 'Missing two factor header', 'missing_two_factor')
            if (pt.code && code !== pt.code)
              return no(400, 'Invalid two factor header', 'invalid_two_factor')
          } else if (body.refresh_token !== `pt-refresh-${pt.token}`)
            return no(400, 'Invalid grant: refresh token is invalid', 'invalid_grant')
          pt.token++
          return json({
            token_type: 'Bearer',
            access_token: `pt-token-${pt.token}`,
            refresh_token: `pt-refresh-${pt.token}`,
            expires_in: 86399,
          })
        }
        if (p.startsWith('/files/')) return new Response(Bun.file(`${import.meta.dir}/film.mp4`))
        if (req.headers.get('authorization') !== `Bearer pt-token-${pt.token}`)
          return no(401, 'Token is invalid', 'invalid_token')
        const ana = { name: 'ana', displayName: 'Ana', host, url: `https://${host}/accounts/ana` }
        if (api === 'users/me')
          return json({
            username: 'ana',
            account: ana,
            videoQuota: pt.quota,
            videoQuotaDaily: -1,
            videoChannels: pt.channels.map((x) => ({ ...x, avatars: [] })),
            videoChannelCollaborations: [],
          })
        const newest = (list: any[]) => {
          const from = Number(q.get('start') ?? 0)
          return json({ total: list.length, data: list.slice(from, from + Number(q.get('count'))) })
        }
        const shown = (v: any) => ({ ...v, comments: v.comments ?? 0 })
        if (api === 'users/me/videos')
          return newest(
            // Only the start of a long description.
            pt.videos.map((v) => ({
              ...shown(v),
              description: v.description?.slice(0, 250) ?? null,
            })),
          )
        if (api === 'users/me/videos/comments') return newest(pt.comments)
        const of = api.match(/^video-channels\/([^/]+)(\/videos)?$/)
        const other = of && state.others[decodeURIComponent(of[1])]
        if (other && of[2])
          return newest(
            postsOf(other.id).map((x, i) => ({
              url: `https://tube.example/w/o${i}`,
              publishedAt: x.at,
              name: x.text,
              likes: x.likes,
              comments: 2,
              views: x.likes * 100,
            })),
          )
        if (other) {
          const [name, at = 'tube.example'] = decodeURIComponent(of[1]).split('@')
          return json({
            id: other.id,
            name,
            host: at,
            displayName: `The ${name}`,
            url: `https://${at}/c/${name}`,
            followersCount: other.followers,
          })
        }
        if (of && of[1].startsWith('nobody')) return no(404, 'Video channel not found')
        if (of) return json({ followersCount: 41 })
        if (api === 'accounts/ana/video-playlists') return newest(pt.playlists)
        const list = pt.playlists.find((x) => api === `video-playlists/${x.id}/videos`)
        if (list) {
          list.videos.push(body.videoId)
          return json({ videoPlaylistElement: { id: list.videos.length } })
        }
        const channel = (id: number) => pt.channels.find((x) => x.id === id)
        /** What a PUT or an upload says of a video, as the server keeps it. */
        const kept = ({ privacy, channelId, aiUsage, commercialContent, ...x }: any) => ({
          ...x,
          ...(privacy && { privacy: { id: privacy } }),
          ...(channelId && { channel: channel(channelId) }),
          ...(aiUsage && { aiUsage: { id: aiUsage } }),
          ...(commercialContent && { commercialContent: { id: commercialContent } }),
        })
        const wrong = (x: any) => {
          const short = (s: any, max: number) => s != null && (s.length < 3 || s.length > max)
          if (short(x.name, 120)) return no(400, 'Incorrect request parameters: name')
          if (short(x.description, 10_000))
            return no(400, 'Incorrect request parameters: description')
          if (x.nsfwSummary && !x.nsfw)
            return no(400, 'Cannot set nsfwSummary if the video is not NSFW')
          return null
        }
        if (api === 'videos/upload-resumable') {
          if (req.method === 'POST') {
            if (!channel(body.channelId)) return no(400, 'Incorrect request parameters: channelId')
            const size = Number(req.headers.get('x-upload-content-length'))
            const location = `https://${host}${p}?upload_id=${pt.uploads.length}`
            const bad = wrong(body)
            if (bad) return bad
            pt.uploads.push({ about: body, size, got: 0 })
            return new Response(null, { status: 201, headers: { location } })
          }
          const one = pt.uploads[Number(q.get('upload_id'))]
          if (one.done) return json({ error: { code: 'FileNotFound', message: 'Not found' } }, 404)
          const to = /^bytes \d+-(\d+)\//.exec(req.headers.get('content-range')!)?.[1]
          if (to) one.got = Number(to) + 1
          if (one.got < one.size)
            return new Response(null, {
              status: 308,
              headers: one.got ? { range: `bytes=0-${one.got - 1}` } : {},
            })
          one.done = true
          const uuid = crypto.randomUUID()
          const now = new Date().toISOString()
          pt.videos.unshift({
            ...kept(one.about),
            ...pt.made,
            uuid,
            createdAt: now,
            publishedAt: now,
            views: 0,
            likes: 0,
            files: [{ size: 1, fileUrl: `https://${host}/files/${uuid}.mp4` }],
            streamingPlaylists: [],
          })
          return json({ video: { id: pt.videos.length, uuid } })
        }
        const [, uuid, what, more] = api.split('/')
        const video = pt.videos.find((x) => x.uuid === uuid)
        if (!video) return no(404, 'Video not found')
        const nothing = () => new Response(null, { status: 204 })
        if (what === 'captions') {
          video.captions = { ...video.captions, [more]: body.captionfile }
          return nothing()
        }
        if (what === 'comment-threads' && req.method === 'GET')
          return newest(pt.comments.filter((x) => x.video.uuid === uuid && !x.inReplyToCommentId))
        if (what === 'stats' && more === 'retention')
          return json({
            data: [100, 80, 45, 30, 25].map((retentionPercent, second) => ({
              second,
              retentionPercent,
            })),
          })
        if (what === 'stats')
          return json({ averageWatchTime: 34, totalWatchTime: 408, totalViewers: 12 })
        if (what?.startsWith('comment')) {
          if (req.method === 'DELETE') {
            pt.comments = pt.comments.filter((x) => String(x.id) !== more)
            return nothing()
          }
          return json({ comment: pt.say(uuid, body.text, 'ana', Number(more) || null) })
        }
        if (req.method === 'DELETE') {
          pt.videos = pt.videos.filter((x) => x !== video)
          return nothing()
        }
        if (req.method === 'PUT') {
          const bad = wrong(body)
          if (bad) return bad
          const { thumbnailfile: cover, previewfile: _, ...x } = body
          Object.assign(video, kept(x), cover && { cover })
          return nothing()
        }
        return json(shown(video))
      }
      if (host === 'youtubeanalytics.googleapis.com') {
        // Who watched: views by country, and percents of those YouTube knows more of.
        const of = (rows: any[]) => json({ kind: 'youtubeAnalytics#resultTable', rows })
        const { country, people } = state.ytViewers
        if (u.searchParams.get('dimensions') === 'country') return of(country)
        if (u.searchParams.get('dimensions') === 'ageGroup,gender') return of(people)
        const ids = u.searchParams.get('filters')!.replace('video==', '').split(',')
        // Of one video only. Some watch its start twice.
        if (u.searchParams.get('dimensions') === 'elapsedVideoTimeRatio')
          return ids.length > 1
            ? json({ error: { code: 400, message: 'The query is not supported.' } }, 400)
            : of(Array.from({ length: 100 }, (_, i) => [(i + 1) / 100, 1.2 - i / 100]))
        // Newer videos are not in it yet.
        const known = ids.slice(-2)
        return json({
          kind: 'youtubeAnalytics#resultTable',
          ...(known.length && { rows: known.map((id) => [id, 1200, 95]) }),
        })
      }
      if (host === 'oauth2.googleapis.com') {
        if (body.client_secret !== 'g-secret')
          return json({ error: 'invalid_client', error_description: 'Unauthorized' }, 401)
        const first = body.grant_type === 'authorization_code'
        if (body.code === 'blog-code' || body.refresh_token === 'bl-refresh')
          return json({
            access_token: `bl-token-${++state.bl.tokens}`,
            expires_in: 3599,
            scope: 'https://www.googleapis.com/auth/blogger',
            ...(first && { refresh_token: 'bl-refresh' }),
          })
        if (first ? body.code !== 'good-code' : body.refresh_token !== 'yt-refresh')
          return json({ error: 'invalid_grant', error_description: 'Bad Request' }, 400)
        return json({
          access_token: 'yt-token',
          expires_in: 3599,
          scope: state.ytScope,
          ...(first && { refresh_token: 'yt-refresh' }),
        })
      }
      // A blog that takes Micropub, as Indiekit 1.0.0-beta.32 does.
      if (host === 'micro.example') {
        const { mp } = state
        const no = (status: number, error_description: string) =>
          json({ error: 'invalid_request', error_description }, status)
        if (p === '/') {
          const link = '<https://micro.example/micropub>; rel="micropub"'
          const page = mp.says === 'page' ? '<link rel="micropub" href="/micropub">' : ''
          return new Response(`<html><head><title>Ana</title>${page}</head></html>`, {
            headers: mp.says === 'header' ? { link } : {},
          })
        }
        if (req.headers.get('authorization') !== `Bearer ${mp.token}`)
          return no(401, 'The token is invalid')
        if (p === '/media') {
          const at = `https://micro.example/files/${++seq}.png`
          mp.files.push(at)
          return new Response(null, { status: 202, headers: { location: at } })
        }
        const url = u.searchParams.get('url') ?? body?.url
        const post = mp.posts.find((x) => x.url[0] === url)
        const at = (name?: string) =>
          `https://micro.example/${name?.toLowerCase().replace(/\W+/g, '-') ?? 'note'}-${++seq}`
        if (req.method === 'GET') {
          if (u.searchParams.get('q') === 'config')
            return json({
              'media-endpoint': '/media',
              'destination': [
                { uid: 'https://other.example/', name: 'Other' },
                { uid: 'https://micro.example/', name: 'Ana bakes' },
              ],
            })
          const seen = (x: any) => ({
            type: ['h-entry'],
            properties: { ...x, content: [{ html: '<p>…</p>', value: x.content[0] }] },
          })
          if (url) return post ? json(seen(post)) : no(400, 'No post was found at this URL')
          return mp.lists ? json({ items: mp.posts.map(seen) }) : no(400, 'Which url?')
        }
        mp.to.push(body['mp-destination'])
        if (body.action && !post) return no(404, `No database record found for ${url}`)
        if (body.action === 'delete') {
          mp.posts = mp.posts.filter((x) => x !== post)
          return json({ success: 'delete' })
        }
        if (body.action === 'update') {
          const moves = body.replace.name && body.replace.name[0] !== post.name?.[0]
          Object.assign(post, body.replace, moves && { url: [at(body.replace.name[0])] })
          return new Response(null, {
            status: moves ? 201 : 200,
            headers: moves ? { location: post.url[0] } : {},
          })
        }
        const one = { ...body.properties, published: [new Date().toISOString()] }
        one.url = [at(one.name?.[0])]
        mp.posts.unshift(one)
        return new Response(null, { status: 202, headers: { location: one.url[0] } })
      }
      // Blogger, as its description at blogger.googleapis.com/$discovery/rest?version=v3 has it.
      if (host === 'blogger.googleapis.com') {
        const { bl } = state
        const no = (status: number, reason: string, message: string) =>
          json({ error: { code: status, message, errors: [{ reason, message }] } }, status)
        if (req.headers.get('authorization') !== `Bearer bl-token-${bl.tokens}`)
          return no(401, 'authError', 'Invalid Credentials')
        const q = u.searchParams
        if (p === '/v3/users/self') return json({ id: 'bl-ana', displayName: 'Ana' })
        if (p === '/v3/users/self/blogs')
          return json({
            items: bl.blogs.map(({ id, name, url }) => ({ id, name, url })),
            blogUserInfos: bl.blogs.map((x) => ({
              blog_user_info: { blogId: x.id, hasAdminAccess: !x.author },
            })),
          })
        const [, blog, , id, , comment, act] = p.slice('/v3/'.length).split('/')
        if (!bl.blogs.some((x) => x.id === blog)) return no(404, 'notFound', 'Not Found')
        if (p.endsWith(`${blog}/comments`)) {
          const from = Number(q.get('pageToken') ?? 0)
          const all = bl.comments
            .filter((x) =>
              (q.getAll('status').length ? q.getAll('status') : ['LIVE']).includes(x.status),
            )
            .filter((x) => x.published >= q.get('startDate')!)
          // Two to a page, and what they say only when asked for.
          return json({
            items: all
              .slice(from, from + 2)
              .map((x) => (q.get('fetchBodies') === 'true' ? x : { ...x, content: undefined })),
            ...(from + 2 < all.length && { nextPageToken: String(from + 2) }),
          })
        }
        if (comment) {
          const it = bl.comments.find((x) => x.id === comment && x.post.id === id)!
          it.status = act === 'approve' ? 'LIVE' : 'SPAM'
          return json(it)
        }
        const post = bl.posts.find((x) => x.id === id)
        if (!id) {
          if (req.method === 'GET')
            return json({
              items: bl.posts
                .filter((x) => x.published >= q.get('startDate')!)
                .map((x) => (q.get('fetchBodies') === 'true' ? x : { ...x, content: undefined })),
            })
          const one = {
            ...body,
            id: `bp${++seq}`,
            published: new Date().toISOString(),
            url: `http://rye.blogspot.com/2027/01/${seq}.html`,
            replies: { totalItems: '0' },
          }
          bl.posts.unshift(one)
          return json(one)
        }
        if (!post) return no(404, 'notFound', 'Not Found')
        if (req.method === 'DELETE') {
          bl.posts = bl.posts.filter((x) => x !== post)
          if (q.get('useTrash') === 'true') bl.trash.push(post)
          return new Response(null, { status: 204 })
        }
        return json(Object.assign(post, req.method === 'PATCH' && body))
      }
      if (host === 'www.googleapis.com' && p.includes('/youtube/v3/')) {
        const no = (status: number, reason: string, message: string) =>
          json({ error: { code: status, message, errors: [{ reason, message }] } }, status)
        if (req.headers.get('authorization') !== 'Bearer yt-token')
          return no(401, 'authError', 'Invalid Credentials')
        const q = u.searchParams
        const what = p.split('/youtube/v3/')[1]
        const video = (id: string | null) => state.ytVideos.find((v) => v.id === id)
        const filters = q.has('mine') ? q.get('mine') === 'true' : q.has('forHandle')
        if (['channels', 'playlists'].includes(what) && !filters)
          return no(400, 'missingRequiredParameter', 'No filter selected.')
        if (p.startsWith('/upload/')) {
          if (what === 'videos' && req.method === 'POST') {
            const { title, description } = body.snippet
            if (!title || title.length > 100 || /[<>]/.test(title + description))
              return no(400, 'invalidTitle', 'The request metadata specifies an invalid title.')
            const size = Number(req.headers.get('x-upload-content-length'))
            const upload = state.ytUploads.push({ about: body, size, got: 0 }) - 1
            const location = `https://www.googleapis.com/upload/youtube/v3/videos?upload_id=${upload}`
            return new Response(null, { headers: { location } })
          }
          if (what === 'videos') {
            const one = state.ytUploads[Number(q.get('upload_id'))]
            const [, from, to, size] = req.headers
              .get('content-range')!
              .match(/^bytes (?:(\d+)-(\d+)|\*)\/(\d+)$/)!
            if (Number(size) !== one.size) return no(400, 'badContent', 'Wrong size')
            if (from) {
              if (Number(from) !== one.got || body !== `<${Number(to) - Number(from) + 1} bytes>`)
                return no(400, 'badContent', 'Not the next piece')
              one.got = Number(to) + 1
            }
            if (one.got < one.size)
              return new Response(null, {
                status: 308,
                headers: one.got ? { range: `bytes=0-${one.got - 1}` } : {},
              })
            if (!one.id) {
              one.id = `yt${++state.ytMade}`
              state.ytVideos.unshift({ id: one.id, ...one.about, at: new Date().toISOString() })
            }
            return json({ id: one.id }, 201)
          }
          if (what === 'thumbnails/set') {
            if (state.ytWorking > 0) return no(400, 'invalidImage', 'Still working on the video.')
            Object.assign(video(q.get('videoId')), { cover: body })
            return json({ items: [{}] })
          }
          if (what === 'captions') {
            const [about, srt] = [...body.matchAll(/\r\n\r\n([\s\S]*?)\r\n--/g)].map((m) => m[1])
            const { videoId, ...track } = JSON.parse(about).snippet
            Object.assign(video(videoId), { captions: { ...track, srt } })
            return json({ id: 'track1' })
          }
        }
        const handle = q.get('forHandle')
        if (what === 'channels' && handle && handle !== '@me-tube') {
          const it = state.others[handle]
          return json({
            items: it && [
              {
                id: it.id,
                snippet: { title: `The ${handle}`, customUrl: handle },
                contentDetails: { relatedPlaylists: { uploads: it.id } },
                statistics: { subscriberCount: String(it.followers) },
              },
            ],
          })
        }
        const theirs = postsOf(q.get('playlistId') ?? '').map((x, i) => ({
          snippet: { title: x.text },
          status: { privacyStatus: 'public' },
          contentDetails: { videoId: `o${i}`, videoPublishedAt: x.at },
        }))
        if (theirs.length) return json({ items: theirs })
        if (what === 'videos' && q.get('id')?.startsWith('o0'))
          return json({
            items: Object.values(state.others)[0].posts.map(([, , likes], i) => ({
              id: `o${i}`,
              statistics: {
                likeCount: String(likes),
                commentCount: '2',
                viewCount: String(likes * 100),
              },
            })),
          })
        if (what === 'channels')
          return json({
            items: [
              {
                id: 'UCme',
                snippet: {
                  title: 'Me on YouTube',
                  customUrl: '@me-tube',
                  thumbnails: { medium: { url: 'https://files.example/avatars/youtube.jpg' } },
                },
                status: { longUploadsStatus: state.ytLong },
                contentDetails: { relatedPlaylists: { uploads: 'UUme' } },
                statistics: { subscriberCount: String(state.followers) },
              },
            ],
          })
        if (what === 'playlists')
          return json({
            items: state.ytPlaylists.map(({ id, title }) => ({ id, snippet: { title } })),
          })
        if (what === 'playlistItems' && req.method === 'POST') {
          const list = state.ytPlaylists.find((x) => x.id === body.snippet.playlistId)
          if (!list) return no(404, 'playlistNotFound', 'The playlist cannot be found.')
          list.videos.push(body.snippet.resourceId.videoId)
          return json({ id: `item${list.videos.length}` })
        }
        if (what === 'playlistItems') {
          if (!state.ytVideos.length)
            return no(404, 'playlistNotFound', 'The playlist cannot be found.')
          const from = Number(q.get('pageToken') ?? 0)
          const to = from + Number(q.get('maxResults'))
          return json({
            items: state.ytVideos.slice(from, to).map((v) => ({
              snippet: v.snippet,
              status: v.status,
              contentDetails: { videoId: v.id, videoPublishedAt: v.at },
            })),
            nextPageToken: to < state.ytVideos.length ? String(to) : undefined,
          })
        }
        if (what === 'videos') {
          const v = video(body?.id ?? q.get('id'))
          if (req.method === 'DELETE') {
            if (!v) return no(404, 'videoNotFound', 'The video cannot be found.')
            state.ytVideos = state.ytVideos.filter((x) => x !== v)
            return new Response(null, { status: 204 })
          }
          if (req.method === 'PUT') {
            if (!v) return no(404, 'videoNotFound', 'The video cannot be found.')
            if (!body.snippet.categoryId) return no(400, 'invalidCategoryId', 'No category')
            for (const part of q.get('part')!.split(',')) v[part] = body[part]
            return json(v)
          }
          const working = q.get('part') === 'processingDetails' && state.ytWorking-- > 0
          return json({
            items: q
              .get('id')!
              .split(',')
              .map(video)
              .filter(Boolean)
              .map((x) => ({
                id: x.id,
                snippet: { categoryId: '22', tags: ['kept'], ...x.snippet },
                status: { ...x.status, ...state.ytStatus },
                contentDetails: {
                  regionRestriction: state.ytCountries,
                  contentRating: state.ytAdults ? { ytRating: 'ytAgeRestricted' } : {},
                },
                processingDetails: { processingStatus: working ? 'processing' : 'succeeded' },
                statistics: { viewCount: '1200', likeCount: '30', commentCount: '2' },
              })),
          })
        }
        const comment = (text: string) => ({
          id: `ytc${seen.length}`,
          snippet: {
            textOriginal: text,
            textDisplay: text,
            authorDisplayName: '@me-tube',
            authorChannelId: { value: 'UCme' },
            publishedAt: new Date().toISOString(),
          },
        })
        if (what === 'commentThreads') {
          if (req.method === 'GET') {
            // Held for review: only when asked for.
            const want = q.get('moderationStatus') ?? 'published'
            const is = (x: any) =>
              (x.snippet.topLevelComment.snippet.moderationStatus ?? 'published') === want
            const from = Number(q.get('pageToken') ?? 0)
            const next = from + Number(q.get('maxResults') ?? 20)
            const all = state.ytThreads.filter(is)
            return json({
              items: all.slice(from, next),
              nextPageToken: next < all.length ? String(next) : undefined,
            })
          }
          const { videoId, topLevelComment } = body.snippet
          if (!video(videoId)) return no(404, 'videoNotFound', 'The video cannot be found.')
          const c = comment(topLevelComment.snippet.textOriginal)
          state.ytThreads.unshift({
            id: c.id,
            snippet: { videoId, topLevelComment: c, totalReplyCount: 0 },
          })
          return json({ id: c.id })
        }
        if (what === 'comments/setModerationStatus' || req.method === 'DELETE') {
          const now = q.get('moderationStatus') ?? 'deleted'
          state.edits.push({ on: 'youtube', id: q.get('id')!, now })
          return new Response(null, { status: 204 })
        }
        if (what === 'comments') {
          const id = q.get('parentId') ?? body?.snippet.parentId
          const t = state.ytThreads.find((x) => x.id === id)
          if (req.method === 'GET' && q.has('id')) {
            const all = state.ytThreads.flatMap((x) => x.answers ?? [])
            return json({ items: all.filter((x) => x.id === q.get('id')) })
          }
          if (req.method === 'GET') return json({ items: t.answers })
          if (!t) return no(404, 'parentCommentNotFound', '')
          const c = comment(body.snippet.textOriginal)
          t.answers?.push(c)
          return json(c)
        }
      }

      // LinkedIn
      if (host === 'www.linkedin.com') {
        // Leads in circles for a language it does not have, as some servers are asked for.
        if (p === '/oauth/v2/authorization' && req.headers.get('accept-language') !== 'en')
          return Response.redirect(u.href)
        // An app that was not told where the sign-in comes back.
        if (p === '/oauth/v2/authorization' && notTold)
          return new Response(
            '<html><title>Authorize | LinkedIn</title><h1>Bummer, something went wrong.</h1>The redirect_uri does not match the registered value</html>',
            { headers: { 'content-type': 'text/html' } },
          )
        if (p === '/oauth/v2/accessToken')
          return body?.code === 'good-code' && body?.client_secret === 'li-secret'
            ? json({
                access_token: 'li-token',
                expires_in: 5184000,
                scope: 'openid,profile,w_member_social',
              })
            : json({ error: 'invalid_request', error_description: 'Invalid code' }, 400)
        if (p === '/dms-uploads/captions' && req.method === 'POST')
          return new Response(null, { status: body.file && body.metadata ? 201 : 400 })
        if (p.startsWith('/dms-uploads/') && req.method === 'PUT')
          return new Response(null, { status: 201, headers: { etag: `etag-${p.slice(13)}` } })
      }
      if (host === 'api.linkedin.com') {
        if (req.headers.get('authorization') !== 'Bearer li-token')
          return json({ message: 'Invalid access token' }, 401)
        if (p === '/v2/userinfo')
          return json({
            sub: 'li123',
            name: 'Me on LinkedIn',
            picture: 'https://files.example/avatars/linkedin.jpg',
          })
        const action = u.searchParams.get('action')
        if (p === '/rest/images' && action === 'initializeUpload') {
          const n = ++seq
          return json({
            value: {
              uploadUrl: `https://www.linkedin.com/dms-uploads/img${n}`,
              image: `urn:li:image:I${n}`,
            },
          })
        }
        if (p === '/rest/documents' && action === 'initializeUpload') {
          state.liVideoChecks = 0
          return json({
            value: {
              uploadUrl: 'https://www.linkedin.com/dms-uploads/doc1',
              document: 'urn:li:document:D1',
            },
          })
        }
        if (p === '/rest/videos' && action === 'initializeUpload') {
          const size = body.initializeUploadRequest.fileSizeBytes
          state.liVideoChecks = 0
          return json({
            value: {
              video: `urn:li:video:V${++state.liVideos}`,
              uploadToken: '',
              ...(body.initializeUploadRequest.uploadThumbnail && {
                thumbnailUploadUrl: 'https://www.linkedin.com/dms-uploads/cover',
              }),
              ...(body.initializeUploadRequest.uploadCaptions && {
                captionsUploadUrl: 'https://www.linkedin.com/dms-uploads/captions',
              }),
              uploadInstructions: [
                {
                  uploadUrl: 'https://www.linkedin.com/dms-uploads/v1a',
                  firstByte: 0,
                  lastByte: 9,
                },
                {
                  uploadUrl: 'https://www.linkedin.com/dms-uploads/v1b',
                  firstByte: 10,
                  lastByte: size - 1,
                },
              ],
            },
          })
        }
        if (p === '/rest/videos' && action === 'finalizeUpload') return json({})
        if (state.liVideoGone && decodeURIComponent(p) === `/rest/videos/${state.liVideoGone}`)
          return json({ status: 404 }, 404)
        if (/^\/rest\/(videos|documents)\//.test(p))
          return json({ status: state.liVideoChecks++ ? 'AVAILABLE' : 'PROCESSING' })
        if (p.startsWith('/rest/posts/') && req.method === 'DELETE')
          return new Response(null, { status: 204 })
        if (
          p.startsWith('/rest/posts/') &&
          req.headers.get('x-restli-method') === 'PARTIAL_UPDATE'
        ) {
          const id = decodeURIComponent(p.split('/').pop()!)
          state.edits.push({ on: 'linkedin', id, text: body.patch.$set.commentary })
          return new Response(null, { status: 204 })
        }
        if (p === '/rest/posts' && req.method === 'POST') {
          if (!body.commentary) return json({ status: 422, message: 'commentary is required' }, 422)
          const id = `urn:li:share:${++seq}`
          return new Response(null, { status: 201, headers: { 'x-restli-id': id } })
        }
        const liked = /^\/rest\/reactions\/\(entity:(.+)\)$/.exec(p)
        if (liked && u.searchParams.get('q') === 'entity')
          return json({
            elements: [{ reactionType: 'LIKE', root: decodeURIComponent(liked[1]) }],
            paging: { start: 0, count: 10, total: 7, links: [] },
          })
        // Only an app LinkedIn has reviewed may comment under /rest; /v2 takes every app's.
        if (p.startsWith('/rest/socialActions/'))
          return json(
            {
              status: 403,
              code: 'ACCESS_DENIED',
              message: 'Not enough permissions to access: partnerApiSocialActions.CREATE.20261101',
            },
            403,
          )
        if (/^\/v2\/socialActions\/[^/]+\/comments$/.test(p))
          return json({ id: `${++seq}`, object: body.object }, 201)
      }

      // Telegram
      if (host === 'api.telegram.org') {
        if (p === '/file/bot42:tg-secret/photos/mychannel.jpg') return png()
        const m = p.match(/^\/bot([^/]+)\/(\w+)$/)
        const ok = (result: any) => json({ ok: true, result })
        if (!m || m[1] !== '42:tg-secret')
          return json({ ok: false, error_code: 401, description: 'Unauthorized' }, 401)
        const chats: Record<string, any> = {
          '@mychannel': {
            id: -1001234,
            title: 'My channel',
            username: 'mychannel',
            photo: { small_file_id: 'f-small', big_file_id: 'f-big' },
            linked_chat_id: state.tgTalk ? -1002000 : undefined,
          },
          'talk': { id: -1002000, title: 'My channel chat', type: 'supergroup' },
          '@second': { id: -1005678, title: 'Second channel', username: 'second' },
          'group': {
            id: state.tgMoved ? -10077777 : -77,
            title: 'Book club',
            type: 'group',
            is_forum: state.tgTopics.length > 0,
          },
        }
        const chat =
          chats[String(body?.chat_id)] ??
          Object.values(chats).find((x) => String(x.id) === String(body?.chat_id))
        if (state.tgMoved && String(body?.chat_id) === '-77')
          return json(
            {
              ok: false,
              error_code: 400,
              description: 'Bad Request: group chat was upgraded to a supergroup chat',
              parameters: { migrate_to_chat_id: -10077777 },
            },
            400,
          )
        if (m[2] === 'getMe') return ok({ id: 42, is_bot: true, username: 'wingpost_bot' })
        if (m[2] === 'getUpdates')
          return state.tgTaken
            ? json(
                {
                  ok: false,
                  error_code: 409,
                  description: 'Conflict: terminated by other getUpdates request',
                },
                409,
              )
            : ok(state.tgUpdates)
        if (m[2] === 'getFile' && body?.file_id === 'f-small')
          return ok({ file_id: 'f-small', file_path: 'photos/mychannel.jpg' })
        if (m[2] === 'getFile' && body?.file_id === 'big')
          return json(
            { ok: false, error_code: 400, description: 'Bad Request: file is too big' },
            400,
          )
        // Any other file is where `listed` has it.
        if (m[2] === 'getFile') return ok({ file_id: body?.file_id, file_path: body?.file_id })
        if (!chat)
          return json(
            { ok: false, error_code: 400, description: 'Bad Request: chat not found' },
            400,
          )
        if (m[2] === 'getChat')
          return ok({
            type: 'channel',
            ...chat,
            permissions: { can_send_messages: !state.tgSilent },
          })
        if (m[2] === 'getChatMemberCount') return ok(state.followers)
        if (m[2] === 'setMessageReaction') return ok(true)
        if (m[2] === 'getChatMember' && chat.id === -1002000) return ok({ status: state.tgTalk })
        if (m[2] === 'sendMessage' && chat.id === -1002000 && state.tgTalk !== 'administrator')
          return json(
            {
              ok: false,
              error_code: 403,
              description: 'Forbidden: bot is not a member of the chat',
            },
            403,
          )
        if (m[2] === 'getChatMember')
          return ok(
            chat.type
              ? { status: 'member' }
              : state.tgAdmin
                ? { status: 'administrator', can_post_messages: true }
                : { status: 'left' },
          )
        // A bot may delete its messages for 48 hours; tgOld: the messages are older than that.
        if (m[2] === 'deleteMessage')
          return state.tgOld
            ? json(
                {
                  ok: false,
                  error_code: 400,
                  description: "Bad Request: message can't be deleted",
                },
                400,
              )
            : ok(true)
        if (m[2] === 'pinChatMessage') {
          if (state.tgCannotPin)
            return json(
              {
                ok: false,
                error_code: 400,
                description: 'Bad Request: not enough rights to manage pinned messages in the chat',
              },
              400,
            )
          state.pins.push(`telegram ${body.message_id}`)
          return ok(true)
        }
        if (m[2] === 'editMessageMedia')
          return ok({ message_id: Number(body.message_id), chat: { id: chat.id } })
        // What a message holds, a rich one too, whose tags must close in order.
        const html: string | undefined = body?.rich_message?.html
        const open: string[] = []
        for (const [, end, tag] of html?.matchAll(/<(\/?)([\w-]+)[^>]*>/g) ?? [])
          if (tag !== 'br' && (end ? open.pop() !== tag : open.push(tag) > 16)) open.push('wrong')
        const blocks = html?.match(/<(p|pre|blockquote)>/g)?.length ?? 0
        if (
          open.length ||
          blocks > 500 ||
          (html?.length ?? 0) > 40_000 ||
          body?.text?.length > 4096
        )
          return json(
            { ok: false, error_code: 400, description: 'Bad Request: message is too long' },
            400,
          )
        // Words of a message, or those under a photo: each has its own call.
        if (m[2] === 'editMessageText' || m[2] === 'editMessageCaption') {
          const files = m[2] === 'editMessageCaption'
          if (state.tgFiles.has(body.message_id) !== files)
            return json(
              {
                ok: false,
                error_code: 400,
                description: `Bad Request: there is no ${files ? 'caption' : 'text'} in the message to edit`,
              },
              400,
            )
          const text = files ? body.caption : (body.text ?? html)
          if (files && text.length > 1024)
            return json(
              { ok: false, error_code: 400, description: 'Bad Request: MEDIA_CAPTION_TOO_LONG' },
              400,
            )
          state.edits.push({ on: 'telegram', id: String(body.message_id), text, files })
          return ok({ message_id: body.message_id, chat: { id: chat.id } })
        }
        if (m[2].startsWith('send')) {
          const topic = Number(body.message_thread_id ?? 0)
          if (topic && !state.tgTopics.includes(topic))
            return json(
              { ok: false, error_code: 400, description: 'Bad Request: message thread not found' },
              400,
            )
          if (m[2] === 'sendChatAction') return ok(true)
          const parts = m[2] === 'sendMediaGroup' ? JSON.parse(body.media) : []
          const files = parts.flatMap((x: any) =>
            [x.media, x.cover, x.thumbnail].flatMap((to) => to?.slice('attach://'.length) ?? []),
          )
          const one = /^send(Photo|Video|Animation)$/.exec(m[2])?.[1].toLowerCase()
          const none = [...files, one ?? []].flat().find((x: string) => !body[x])
          if (none)
            return json(
              { ok: false, error_code: 400, description: `Bad Request: no file ${none}` },
              400,
            )
          if (!/^send(Rich)?Message$/.test(m[2])) state.tgFiles.add(seq + 1)
          const msg = () => ({
            message_id: (state.tgLast = ++seq),
            chat: { id: chat.id, username: chat.username },
          })
          if (m[2] !== 'sendMediaGroup') return ok(msg())
          return ok(parts.map(msg))
        }
      }

      // Matrix: the site of a name says where its server is
      if (host === 'mx.example')
        return p === '/.well-known/matrix/client'
          ? json({ 'm.homeserver': { base_url: 'https://matrix.mx.example/' } })
          : new Response('<h1>Hello</h1>', { status: 404 })
      if (host === 'matrix.mx.example') {
        const { mx } = state
        const no = (status: number, errcode: string) => json({ errcode, error: errcode }, status)
        if (p.endsWith('/v3/login'))
          return /^@(ana|cleo):mx\.example$/.test(body.identifier.user) &&
            body.password === 'mx-secret'
            ? json({ access_token: `mx-token-${++mx.signedIn}`, user_id: body.identifier.user })
            : no(403, 'M_FORBIDDEN')
        if (req.headers.get('authorization') !== `Bearer mx-token-${mx.signedIn}`)
          return no(401, 'M_UNKNOWN_TOKEN')
        if (p.endsWith('/v3/sync')) {
          const own = (type: string, content: any, by = 'bob') => ({
            type: `m.room.${type}`,
            state_key: '',
            sender: `@${by}:mx.example`,
            content,
          })
          const join = mx.rooms.map((r) => [
            r.id,
            {
              state: {
                events: [
                  own(
                    'create',
                    { room_version: r.version ?? '12', ...(r.space && { type: 'm.space' }) },
                    r.by,
                  ),
                  own('name', { name: r.name }),
                  ...(r.alias ? [own('canonical_alias', { alias: r.alias })] : []),
                  ...(r.encrypted ? [own('encryption', {})] : []),
                ],
              },
              // What changed last is not in the state above.
              timeline: { events: [own('power_levels', r.power ?? {})] },
              summary: { 'm.joined_member_count': r.people },
            },
          ])
          const direct = mx.rooms.filter((r) => r.direct).map((r) => r.id)
          return json({
            account_data: {
              events: [{ type: 'm.direct', content: { '@bob:mx.example': direct } }],
            },
            rooms: { join: Object.fromEntries(join) },
          })
        }
        if (p.endsWith('/media/config')) return json({ 'm.upload.size': 50_000_000 })
        if (p.endsWith('/v3/upload')) return json({ content_uri: `mxc://mx.example/f${++seq}` })
        const [room, what, id = '', once] = p.split('/rooms/')[1].split('/').map(decodeURIComponent)
        if (!mx.rooms.some((r) => r.id === room)) return no(403, 'M_FORBIDDEN')
        const at = mx.events.findIndex((e) => e.event_id === (what === 'send' ? '' : id))
        const seen = (e: any) => {
          const now = mx.events.findLast(
            (x) =>
              x.content['m.relates_to']?.rel_type === 'm.replace' &&
              x.content['m.relates_to'].event_id === e.event_id,
          )
          return now ? { ...e, unsigned: { 'm.relations': { 'm.replace': now } } } : e
        }
        switch (what) {
          case 'send': {
            // The same one again is the one that is there.
            const had = mx.events.find((e) => e.once === once)
            if (had && !mx.forgets) return json({ event_id: had.event_id })
            const again =
              id === 'm.reaction' &&
              mx.events.some(
                (e) =>
                  e.type === id &&
                  e.sender === '@ana:mx.example' &&
                  Bun.deepEquals(e.content, body),
              )
            if (again) return no(400, 'M_DUPLICATE_ANNOTATION')
            const event_id = mx.say('ana', body, Date.now(), id)
            Object.assign(mx.events.at(-1), { once, room_id: room })
            return json({ event_id })
          }
          case 'redact':
            if (at < 0) return no(404, 'M_NOT_FOUND')
            mx.events[at].content = {}
            return json({ event_id: `$r${++seq}` })
          case 'relations':
            return json({
              chunk: mx.events.filter(
                (e) => e.type === 'm.reaction' && e.content['m.relates_to']?.event_id === id,
              ),
            })
          case 'event':
            return at < 0 ? no(404, 'M_NOT_FOUND') : json(seen(mx.events[at]))
          case 'context':
            return at < 0 ? no(404, 'M_NOT_FOUND') : json({ end: String(at + 1) })
          case 'state':
            if (id === 'm.room.encryption')
              return mx.rooms.some((r) => r.id === room && r.encrypted)
                ? json({ algorithm: 'm.megolm.v1.aes-sha2' })
                : no(404, 'M_NOT_FOUND')
            if (req.method === 'GET')
              return mx.pinned.length ? json({ pinned: mx.pinned }) : no(404, 'M_NOT_FOUND')
            mx.pinned = body.pinned
            return json({ event_id: `$p${++seq}` })
          case 'messages': {
            const { senders } = JSON.parse(u.searchParams.get('filter')!)
            if (u.searchParams.get('dir') === 'f')
              return json({
                chunk: mx.events
                  .slice(Number(u.searchParams.get('from')))
                  .filter((e) => senders.includes(e.sender)),
              })
            // A few at a time, the newest first.
            const all = mx.events.filter((e) => e.room_id === room).toReversed()
            const from = Number(u.searchParams.get('from') ?? 0)
            return json({
              chunk: all.slice(from, from + 5).map(seen),
              state: [
                {
                  type: 'm.room.member',
                  state_key: '@bob:mx.example',
                  content: { displayname: 'Bob B.' },
                },
              ],
              ...(from + 5 < all.length && { end: String(from + 5) }),
            })
          }
        }
        return no(404, 'M_UNRECOGNIZED')
      }

      // Slack: an error comes with status 200 too
      if (host === 'files.slack.example') return new Response('OK')
      if (host === 'slack.com' && p.startsWith('/api/')) {
        const no = (error: string, more = {}) => json({ ok: false, error, ...more })
        const ok = (more = {}) => json({ ok: true, ...more })
        if (req.headers.get('authorization') !== 'Bearer xoxb-sl-secret') return no('invalid_auth')
        const { channel = body.channel_id, ts = body.timestamp } = body
        if (channel && !state.slChannels.some((x) => x.id === channel)) return no('not_in_channel')
        const at = state.slMessages.findIndex((x) => x.channel === channel && x.ts === ts)
        const post = (more: object) => {
          const { thread_ts, blocks, text } = body
          const m = {
            channel,
            ts: `17000000${++seq}.000100`,
            thread_ts,
            text,
            blocks: blocks && JSON.parse(blocks),
            ...more,
          }
          if (JSON.stringify(m.blocks ?? '').includes('"text":""')) return
          state.slMessages.push(m)
          return m
        }
        switch (p.slice(5)) {
          case 'users.conversations': {
            // One on a page.
            const n = Number(body.cursor ?? 0)
            const next_cursor = n + 1 < state.slChannels.length ? String(n + 1) : ''
            return ok({
              channels: state.slChannels.slice(n, n + 1),
              response_metadata: { next_cursor },
            })
          }
          case 'files.getUploadURLExternal': {
            if (!Number(body.length)) return no('missing_argument')
            const file_id = `F${++seq}`
            state.slFiles[file_id] = { name: body.filename, alt: body.alt_txt }
            return ok({ file_id, upload_url: `https://files.slack.example/up/${file_id}` })
          }
          case 'files.completeUploadExternal': {
            const files = JSON.parse(body.files).map((f: any) => f.id)
            const m = post({ files })
            if (!m) return no('invalid_blocks')
            for (const f of files)
              state.slFiles[f].shares = { private: { [channel]: [{ ts: m.ts }] } }
            return ok({ files: files.map((id: string) => ({ id })) })
          }
          case 'files.info': {
            const f = state.slFiles[body.file]
            // In the channel a moment later.
            const shares = f.asked ? f.shares : {}
            f.asked = true
            return ok({ file: { id: body.file, shares } })
          }
          case 'files.delete':
            if (!state.slFiles[body.file]) return no('file_not_found')
            delete state.slFiles[body.file]
            return ok()
          case 'chat.postMessage': {
            const m = post({})
            return m ? ok({ channel, ts: m.ts }) : no('invalid_blocks')
          }
          case 'chat.getPermalink':
            return ok({
              permalink: `https://bakery.slack.com/archives/${channel}/p${body.message_ts.replace('.', '')}`,
            })
          case 'chat.update':
            if (at < 0) return no('message_not_found')
            state.slMessages[at] = {
              ...state.slMessages[at],
              text: body.text,
              blocks: JSON.parse(body.blocks),
            }
            return ok({ channel, ts })
          case 'chat.delete':
            if (at < 0) return no('message_not_found')
            state.slMessages.splice(at, 1)
            return ok()
          case 'pins.add':
            if (at < 0) return no('message_not_found')
            state.slMessages[at].pinned = true
            return ok()
        }
      }

      // Misskey: every call is a POST, and a fault is a 400 with a code (from a real 2026.12.1).
      if (host === 'misskey.example') {
        const { mk } = state
        const no = (code: string, status = 400, info?: object) =>
          json({ error: { message: `${code} (said by Misskey)`, code, info } }, status)
        const call = p.replace('/api/', '')
        if (req.method !== 'POST') return json({}, 404)
        if (call === 'meta') return json({ version: '2026.12.1', maxNoteTextLength: mk.maxText })
        if (/^miauth\/[\w-]{36}\/check$/.test(call))
          return json(
            mk.yes ? { ok: true, token: mk.token, user: { id: 'mk-ana' } } : { ok: false },
          )
        if (req.headers.get('authorization') !== `Bearer ${mk.token}`)
          return no('AUTHENTICATION_FAILED', 401)
        const ana = {
          id: 'mk-ana',
          username: 'ana',
          host: null,
          name: 'Ana of Misskey',
          avatarUrl: 'https://files.example/avatars/misskey.png',
          followersCount: 41,
          isSilenced: mk.silenced,
          movedTo: mk.movedTo,
          policies: { maxFileSizeMb: 20 },
        }
        const note = mk.notes.find((x) => x.id === body?.noteId)
        switch (call) {
          case 'i':
            return json(ana)
          case 'drive/files/create': {
            const id = `mf${++seq}`
            const type = String(body.name).endsWith('.mp4') ? 'video/mp4' : 'image/png'
            mk.files[id] = {
              id,
              type,
              name: body.name,
              comment: body.comment ?? null,
              isSensitive: body.isSensitive === 'true',
              url: `https://files.example/mk/${id}`,
              thumbnailUrl: `https://files.example/mk/${id}-small`,
            }
            return json(mk.files[id])
          }
          case 'notes/create': {
            if (body.replyId && !mk.notes.some((x) => x.id === body.replyId))
              return no('NO_SUCH_REPLY_TARGET')
            if (!body.text && !body.fileIds && !body.renoteId && !body.poll)
              return no('INVALID_PARAM')
            const n = {
              id: `n${++seq}`,
              createdAt: new Date().toISOString(),
              userId: ana.id,
              user: ana,
              text: body.text,
              cw: body.cw ?? null,
              visibility: body.visibility ?? 'public',
              visibleUserIds: body.visibleUserIds,
              replyId: body.replyId ?? null,
              renoteId: body.renoteId ?? null,
              files: (body.fileIds ?? []).map((x: string) => mk.files[x]),
              poll: body.poll && {
                choices: body.poll.choices.map((text: string) => ({ text, votes: 0 })),
                expiresAt: new Date(Date.now() + body.poll.expiredAfter).toISOString(),
              },
              reactionCount: 0,
              renoteCount: 0,
              repliesCount: 0,
            }
            mk.notes.unshift(n)
            return json({ createdNote: n })
          }
          case 'notes/show':
            return note ? json(note) : no('NO_SUCH_NOTE')
          case 'notes/delete':
            if (!note) return no('NO_SUCH_NOTE')
            mk.notes = mk.notes.filter((x) => x !== note)
            return new Response(null, { status: 204 })
          case 'notes/reactions/create':
            if (mk.reactions[body.noteId]) return no('ALREADY_REACTED')
            mk.reactions[body.noteId] = body.reaction
            return new Response(null, { status: 204 })
          case 'notes/reactions/delete':
            if (!mk.reactions[body.noteId]) return no('NOT_REACTED')
            delete mk.reactions[body.noteId]
            return new Response(null, { status: 204 })
          case 'notes/search-by-tag':
            return json(
              mk.notes.filter((x) => x.text?.toLowerCase().includes(`#${body.tag.toLowerCase()}`)),
            )
          case 'i/pin':
            if (mk.pinned.length >= 5) return no('PIN_LIMIT_EXCEEDED')
            mk.pinned.unshift(body.noteId)
            return json(ana)
          case 'i/notifications': {
            const at = mk.notifications.findIndex((x) => x.id === body.untilId) + 1
            return json(
              mk.notifications
                .slice(at, at + body.limit)
                .filter((x) => body.includeTypes.includes(x.type)),
            )
          }
          case 'users/notes': {
            const posts = postsOf(body.userId)
            return json(
              posts.length
                ? posts.map((x, i) => ({
                    id: `o${i}`,
                    createdAt: x.at,
                    text: x.text,
                    reactionCount: x.likes,
                    renoteCount: 1,
                    repliesCount: 1,
                  }))
                : mk.notes
                    .filter(
                      (x) =>
                        x.userId === body.userId &&
                        (body.withReplies || !x.replyId) &&
                        // A quote is none.
                        (body.withRenotes !== false || !x.renoteId || x.text) &&
                        +new Date(x.createdAt) > (body.sinceDate ?? 0),
                    )
                    .slice(0, body.limit),
            )
          }
          case 'users/show': {
            const name = body.host ? `${body.username}@${body.host}` : body.username
            const it = state.others[name]
            return body.username === 'ana'
              ? json(ana)
              : it
                ? json({
                    id: it.id,
                    username: body.username,
                    host: body.host,
                    name: `The ${body.username}`,
                    followersCount: it.followers,
                  })
                : no('NO_SUCH_USER', 404)
          }
          case 'users/search-by-username-and-host':
            return json([
              { id: 'mk-bob', username: 'bob', host: null, name: 'Bob' },
              { id: 'mk-bo', username: 'boris', host: 'other.example', name: null },
            ])
        }
        return no('NO_SUCH_ENDPOINT', 404)
      }

      if (host === 'api.line.me') {
        const { line } = state
        const id = `line-${++seq}`
        const say = (v: object, status = 200, more = {}) =>
          Response.json(v, { status, headers: { 'x-line-request-id': id, ...more } })
        if (p === '/oauth2/v3/token')
          return body?.client_id === '2001' && body.client_secret === 'line-secret'
            ? say({ token_type: 'Bearer', access_token: 'line-token', expires_in: 900 })
            : say(
                { error: 'invalid_request', error_description: "Invalid 'client_credentials'." },
                400,
              )
        if (req.headers.get('authorization') !== 'Bearer line-token')
          return say({ message: 'Authentication failed' }, 401)
        switch (p.replace('/v2/bot/', '')) {
          case 'info':
            return say({ userId: 'U1', basicId: '@216bakery', displayName: 'Rye Bakery' })
          case 'message/quota':
            return say({ type: 'limited', value: line.quota })
          case 'message/quota/consumption':
            return say({ totalUsage: line.used })
          case 'insight/followers': {
            // Of today it does not know yet.
            const ready =
              u.searchParams.get('date')! <
              new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10).replaceAll('-', '')
            return say(
              ready
                ? { status: 'ready', followers: line.friends + 2, blocks: 2 }
                : { status: 'unready', followers: null, blocks: null },
            )
          }
          case 'insight/message/event':
            return say({
              overview: line.seen[u.searchParams.get('requestId')!] ?? {
                uniqueImpression: null,
                uniqueClick: null,
              },
            })
          case 'message/broadcast': {
            const key = req.headers.get('x-line-retry-key')!
            const out = line.sent.get(key)
            if (out)
              return say({ message: 'The retry key is already accepted' }, 409, {
                'x-line-accepted-request-id': out.id,
              })
            if (
              !/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/.test(key) ||
              !(body.messages?.length <= 5)
            )
              return say({ message: 'The request body has 1 error(s)' }, 400)
            const wrong = body.messages.findIndex((m: any) =>
              m.type === 'text'
                ? !m.text || m.text.length > 5000
                : ![m.originalContentUrl, m.previewImageUrl].every((x) =>
                    x?.startsWith('https://'),
                  ),
            )
            if (wrong >= 0)
              return say(
                {
                  message: 'The request body has 1 error(s)',
                  details: [{ message: 'Must be valid', property: `messages[${wrong}]` }],
                },
                400,
              )
            if (line.used + line.friends > line.quota)
              return say({ message: 'You have reached your monthly limit.' }, 429)
            line.used += line.friends
            line.sent.set(key, { id, ...body })
            return say({})
          }
        }
      }

      // Viber: so does an error
      if (host === 'chatapi.viber.com') {
        const { viber } = state
        const ok = (more = {}) => json({ status: 0, status_message: 'ok', ...more })
        const no = (status: number, status_message: string) => json({ status, status_message })
        if (body?.auth_token !== 'viber-secret') return no(2, 'invalidAuthToken')
        if (p === '/pa/get_account_info')
          return ok({
            id: 'pa:7534',
            chat_hostname: 'Rye Bakery',
            members: [
              { id: 'a1=', name: 'Bob', role: 'admin' },
              ...(viber.admin ? [{ id: viber.admin, name: 'Ana', role: 'superadmin' }] : []),
            ],
          })
        if (p === '/pa/set_webhook') {
          if (!viber.opens || !body.url?.startsWith('https://')) return no(1, 'invalidUrl')
          viber.webhook = body.url
          return ok({ event_types: ['delivered'] })
        }
        if (p === '/pa/post') {
          if (!viber.webhook) return no(10, 'webhookNotSet')
          const { type, from, text, media, size } = body
          if (from !== viber.admin) return no(3, 'badData')
          const max = { text: 7000, picture: 768 }[type as string] ?? 0
          if (
            (type === 'text' ? !text : !media?.startsWith('https://')) ||
            (type === 'picture' && (text === undefined || !/\.jpe?g\?/.test(media))) ||
            (type === 'video' && !size) ||
            (text?.length ?? 0) > max
          )
            return no(4, 'missingData')
          viber.posts.push(body)
          return ok({ message_token: 5741311803571721000 + ++seq })
        }
      }

      // Zalo: an error comes with status 200 too
      if (host === 'bot-api.zaloplatforms.com') {
        const m = p.match(/^\/bot([^/]+)\/(\w+)$/)
        const ok = (result?: object) => json({ ok: true, result })
        const no = (error_code: number, description: string) =>
          json({ ok: false, error_code, description })
        if (m?.[1] !== '77:zalo-secret') return no(401, 'Unauthorized')
        if (m[2] === 'getMe')
          return ok({
            id: '77',
            account_name: 'bot.VDKyGxQvc',
            account_type: 'BASIC',
            can_join_groups: state.zaloJoins,
          })
        // One message at a time, each told once.
        if (m[2] === 'getUpdates')
          return state.zaloHeard.length ? ok(state.zaloHeard.shift()) : no(408, 'Request timeout')
        if (!state.zaloGroups.includes(body?.chat_id)) return no(422, 'Not allowed')
        if (m[2] === 'sendChatAction') return ok()
        const words = body.text ?? body.caption ?? ''
        if (m[2] === 'sendMessage' && !words) return no(400, 'text is required')
        if (words.length > 2000) return no(400, 'text is too long')
        if (m[2] === 'sendPhoto' && !body.photo) return no(424, 'Invalid photo')
        if (m[2] === 'sendFile' && !body.file) return no(431, 'Invalid file')
        return ok({ message_id: `z${++seq}`, date: Date.now() })
      }

      // Zernio's storage, where a reserved upload is put
      if (host === 'uploads.zernio.example' && req.method === 'PUT') {
        const r = zReserved.get(p.slice(1))
        if (!r || r.expired || ct !== r.type)
          return new Response('<Error>SignatureDoesNotMatch</Error>', { status: 403 })
        r.done = true
        state.zUploads.push({
          size: Number(String(body).match(/\d+/)?.[0] ?? 0),
          type: ct,
          name: r.name,
        })
        return new Response(null)
      }

      // Zernio
      if (host === 'api.zernio.com' && p.startsWith('/v2/')) {
        if (!/^Bearer sk_test2?$/.test(req.headers.get('authorization') ?? ''))
          return json(
            {
              error: {
                code: 'invalid_credentials',
                type: 'authentication_error',
                message: 'Invalid API key',
              },
            },
            401,
          )
        const q = u.searchParams
        const z = p.slice(3)
        // A post moves on each time it is read: processing, then published or failed.
        const read = (post: any) => {
          for (const l of post.platforms) {
            if (state.zNamed && l.platform === 'tiktok' && l.status === 'published') {
              l.platformPostId = l.platformPostId.replace(/.*~zp/, '73')
              l.platformPostUrl = `https://www.tiktok.com/@me/video/${l.platformPostId}`
            }
            // Over 25 posts in an hour: this one waits.
            if (Date.parse(l.scheduledFor) > Date.now()) continue
            if (l.status === 'processing' || l.status === 'pending') {
              l.status = state.zHold ? 'pending' : 'processing'
              l.hold = state.zHold ? { reason: state.zHold } : undefined
            }
            if (l.status === 'processing' && --state.zBusy < 0) {
              const f = state.zFail.shift()
              if (f) Object.assign(l, { status: 'failed', error: { ...f, source: 'user' } })
              else {
                const id = `zp${++seq}`
                Object.assign(l, {
                  status: 'published',
                  error: null,
                  platformPostId: id,
                  platformPostUrl: `https://${l.platform}.example/posts/${id}`,
                })
                // TikTok names it later: until then its id is that of the upload.
                if (l.platform === 'tiktok')
                  Object.assign(l, {
                    platformPostId: `v_pub_url~${id}`,
                    platformPostUrl: null,
                    ...(state.zUnconfirmed && { publicPostUnconfirmed: true }),
                  })
                if (state.zDropped.length)
                  l.platformOptions = {
                    ...l.platformOptions,
                    droppedCollaborators: state.zDropped.splice(0),
                  }
              }
            }
          }
          return post
        }
        if (/^\/channels\/x\/\w+\/retweets$/.test(z)) {
          state.reposts.add(`zernio-x ${body.tweetId}`)
          return json({ data: { retweeted: true } }, 201)
        }
        if (/^\/accounts\/\w+\/destinations$/.test(z)) {
          const at = Number(q.get('cursor') ?? 0)
          const hasMore = at + 1 < state.zBoards.length
          return json({
            data: state.zBoards.slice(at, at + 1).map((name, i) => ({
              id: `board${at + i}`,
              kind: 'board',
              name,
              isDefault: !at,
            })),
            pagination: { nextCursor: hasMore ? String(at + 1) : null, hasMore },
          })
        }
        const { spendableCents, ...topUp } = state.zBalance
        if (z === '/balance')
          return json({ balanceBilling: true, availableCents: spendableCents, spendableCents })
        if (z === '/balance/auto-recharge') return json(topUp)
        if (z === '/accounts' && req.method === 'GET')
          return json({
            data: state.zAccounts.filter((a) => q.get('platform')?.split(',').includes(a.platform)),
            pagination: { nextCursor: null, hasMore: false },
          })
        if (/^\/accounts\/\w+\/sounds$/.test(z)) {
          const by = state.zAccounts.find((a) => a.id === z.split('/')[2])
          // TikTok's charts: the part of a song to play has an id of its own.
          if (by?.platform === 'tiktok')
            return json({
              data: ['Rolling Dough|Baker Street', 'Night Oven|The Crumbs'].map((x, i) => ({
                platform: 'tiktok',
                id: `70${i}`,
                commercialMusicId: `c70${i}`,
                name: x.split('|')[0],
                artist: x.split('|')[1],
                durationSec: 181,
                previewUrl: 'https://files.example/whole.wav',
                clip: {
                  id: `80${i}`,
                  durationSec: 30,
                  previewUrl: 'https://files.example/song.wav',
                },
              })),
            })
          return json({
            data: SONGS.map((x) => ({
              platform: 'instagram',
              audioId: x.audio_id,
              title: x.title,
              displayArtist: x.display_artist,
              durationInMs: x.duration_in_ms,
            })),
          })
        }
        const able = z.match(/^\/accounts\/(\w+)\/capabilities$/)?.[1]
        if (able) {
          const a = state.zAccounts.find((x) => x.id === able)
          const maxLength = { twitter: a.paid ? 25_000 : 280, linkedin: 3000 }[a.platform as string]
          return json({
            accountType: a.platform === 'linkedin' ? 'personal' : null,
            posting: { text: maxLength ? { maxLength } : null, ...a.posting },
            unusableReason: a.unusable,
          })
        }
        if (z === '/media/uploads') {
          const key = req.headers.get('idempotency-key')
          if (!key) return json({ error: { message: 'Idempotency-Key header is required' } }, 400)
          if (zAnswers.has(key)) return json(zAnswers.get(key), 201)
          const id = `up${++seq}`
          zReserved.set(id, { name: body.filename, type: body.contentType, done: false })
          const answer = {
            id,
            uploadUrl: `https://uploads.zernio.example/${id}?X-Amz-Signature=sig`,
            url: `https://media.zernio.example/${id}`,
            expiresIn: 3600,
          }
          zAnswers.set(key, answer)
          return json(answer, 201)
        }
        const done = /^\/media\/uploads\/([^/]+)\/complete$/.exec(z)
        if (done) {
          const r = zReserved.get(done[1])
          if (!r?.done) return json({ error: { message: 'Nothing was uploaded' } }, 400)
          r.completed = true
          return json({
            id: done[1],
            url: `https://media.zernio.example/${done[1]}`,
            status: 'completed',
          })
        }
        if (/^\/comments(\/[^/]+\/replies)?$|^\/posts$/.test(z) && req.method === 'POST') {
          // One that may be out is never sent twice: its key gets the same answer again.
          const key = `unsure ${req.headers.get('idempotency-key')}`
          if (state.zUnsure > 0 && state.zUnsure--) zAnswers.set(key, true)
          if (zAnswers.has(key))
            return json(
              {
                error: {
                  code: 'platform_api_error',
                  message: 'The platform did not confirm it. It may already be posted.',
                  retryable: false,
                },
              },
              503,
            )
        }
        if (z === '/posts' && req.method === 'POST') {
          const key = req.headers.get('idempotency-key')
          if (!key) return json({ error: { message: 'Idempotency-Key header is required' } }, 400)
          const again = state.zPosts.find((x) => x.key === key)
          if (again) return json(again, 202)
          const files: { url: string }[] = body.mediaItems ?? []
          if (!files.every((m) => zReserved.get(m.url.split('/').pop()!)?.completed))
            return json({ error: { message: 'An upload is not complete' } }, 400)
          const names = (xs: any[] = []) => JSON.stringify(xs.map((m) => m.url))
          const twin = state.zPosts.find(
            (x) =>
              x.content === body.content &&
              names(x.mediaItems) === names(body.mediaItems) &&
              x.platforms[0].accountId === body.platforms[0].accountId &&
              !['failed', 'cancelled'].includes(x.platforms[0].status) &&
              Date.parse(x.createdAt) > Date.now() - 24 * 3600_000,
          )
          if (twin)
            return json(
              {
                error: {
                  code: 'duplicate_content',
                  message: 'This content is already posted on this account within 24 hours.',
                  details: { existingPostId: twin.id },
                },
              },
              409,
            )
          const post = {
            createdAt: new Date().toISOString(),
            id: `zpost${++seq}`,
            key,
            externalId: body.externalId ?? null,
            content: body.content,
            mediaItems: body.mediaItems ?? [],
            platforms: body.platforms.map((d: any) => ({
              ...d,
              status: state.zLater ? 'pending' : 'processing',
              scheduledFor: state.zLater && new Date(Date.now() + state.zLater).toISOString(),
              platformPostId: null,
              platformPostUrl: null,
              removedFromPlatformAt: null,
              error: null,
            })),
          }
          state.zPosts.push(post)
          const warnings = state.zWarnings.splice(0)
          return json({ ...post, ...(warnings.length && { warnings }) }, 202)
        }
        if (z === '/posts' && req.method === 'GET')
          return json({
            data: state.zPosts.filter((x) => x.externalId === q.get('externalId')).map(read),
            pagination: { nextCursor: null, hasMore: false },
          })
        const one = /^\/posts\/([^/]+)(\/retries|\/platform-deletions|\/edits|\/poll)?$/.exec(z)
        const post = one && state.zPosts.find((x) => x.id === one[1])
        if (one && !post)
          return json({ error: { code: 'post_not_found', message: 'Post not found' } }, 404)
        if (one && !one[2]) return json(read(post))
        if (one?.[2] === '/poll') {
          const l = post.platforms.find((x: any) => x.accountId === q.get('accountId'))
          if (state.zInstagramLogin)
            return json(
              {
                error: {
                  code: 'instagram_poll_requires_facebook_login',
                  message: 'This account must be connected through Facebook Login',
                },
              },
              400,
            )
          const texts: string[] = l?.platformOptions?.poll?.options ?? []
          return json({
            postId: post.id,
            platform: 'instagram',
            accountId: l?.accountId,
            platformPostId: l?.platformPostId,
            poll: texts.length
              ? {
                  options: texts.map((text, i) => ({ text, votesPercentage: i ? 0.38 : 0.62 })),
                  totalVotes: 421,
                  expiresAt: null,
                }
              : null,
          })
        }
        if (one?.[2] === '/retries') {
          for (const l of post.platforms) if (l.status === 'failed') l.status = 'processing'
          return json({ id: `job_post_${post.id}`, status: 'queued', type: 'post_publish' }, 202)
        }
        if (one?.[2] === '/platform-deletions' || one?.[2] === '/edits') {
          const key = req.headers.get('idempotency-key')
          if (!key) return json({ error: { message: 'Idempotency-Key header is required' } }, 400)
          if (zAnswers.has(key)) return json(zAnswers.get(key), 202)
          const l = post.platforms.find((x: any) => x.accountId === body.accountId)
          if (['instagram', 'tiktok'].includes(body.platform))
            return json({ error: { message: 'It does not let apps delete posts' } }, 400)
          const job = {
            id: `job${++seq}`,
            status: 'queued',
            type: 'post_unpublish',
            leg: l,
            content: body.content,
          }
          state.zJobs[job.id] = job
          const { leg: _, content: _c, ...shown } = job
          zAnswers.set(key, shown)
          return json(shown, 202)
        }
        const job = /^\/jobs\/([^/]+)$/.exec(z)
        if (job && state.zJobs[job[1]]) {
          const j = state.zJobs[job[1]]
          if (j.status === 'queued') j.status = state.zJobFails-- > 0 ? 'failed' : 'succeeded'
          if (j.status === 'failed')
            return json({
              id: j.id,
              status: 'failed',
              errors: [
                {
                  message: 'The network is having trouble',
                  ...(j.content && { details: { writeMayHaveCompleted: true } }),
                },
              ],
            })
          if (j.content)
            state.edits.push({ on: j.leg.platform, id: j.leg.platformPostId, text: j.content })
          else
            Object.assign(j.leg, {
              status: 'cancelled',
              removedFromPlatformAt: new Date().toISOString(),
            })
          const { leg: _, content: _c, ...shown } = j
          return json(shown)
        }
        if (/^\/(comments|reviews)/.test(z) && state.zNoInbox)
          return json({ error: { code: 'inbox_required', message: 'Inbox access required' } }, 403)
        if (z === '/reviews') {
          const since = q.get('updatedSince')
          if (!since || Date.parse(since) < Date.now() - 90 * 86400_000)
            return json({ error: { message: 'updatedSince: at most 90 days ago' } }, 400)
          // By when Zernio saw the change: a review is hours old before it does.
          const all = state.zReviews.filter((x) => {
            x.seenAt ??= Date.now()
            const answered = Date.parse(x.reply?.updatedAt ?? x.updatedAt)
            return Math.max(x.seenAt, answered) >= Date.parse(since)
          })
          const at = Number(q.get('cursor') ?? 0)
          const hasMore = at + 1 < all.length
          return json({
            data: all.slice(at, at + 1),
            pagination: { nextCursor: hasMore ? String(at + 1) : null, hasMore },
          })
        }
        if (/^\/accounts\/[^/]+\/posts\/\w+\/collaborators$/.test(z))
          return json({
            data: (state.zPosts.at(-1)?.platforms[0].platformOptions?.collaborators ?? []).map(
              (username: string) => ({
                id: '1',
                username,
                inviteStatus: state.igJoined.includes(username) ? 'accepted' : 'pending',
              }),
            ),
          })
        const invite = /^\/accounts\/[^/]+\/collaboration-invites(?:\/(\d+)\/responses)?$/.exec(z)
        if (invite) {
          const nextCursor = null
          if (!invite[1])
            return json({
              data: state.igInvites.map((x) => ({
                mediaId: x.media_id,
                mediaOwnerUsername: x.media_owner_username,
                caption: x.caption ?? null,
                mediaUrl: x.media_url ?? null,
              })),
              pagination: { nextCursor, hasMore: false },
            })
          state.igInvites = state.igInvites.filter((x) => x.media_id !== invite[1])
          return json({ mediaId: invite[1], action: body.action })
        }
        const review = /^\/reviews\/([^/]+)(\/replies)?$/.exec(z)
        if (review) {
          const x = state.zReviews.find((x) => x.id === decodeURIComponent(review[1]))
          if (!x) return json({ error: { code: 'resource_not_found', message: 'Not found' } }, 404)
          if (req.method === 'POST')
            x.reply = { text: body.text, updatedAt: new Date().toISOString() }
          if (req.method === 'DELETE') x.reply = null
          return json(x)
        }
        if (z === '/comments/posts' && state.zOff)
          return json(
            {
              error: { code: 'feature_not_available', details: { reason: 'X_INBOX_NOT_ENABLED' } },
            },
            403,
          )
        if (z === '/comments/posts' && state.zUnread)
          return json({
            data: [],
            pagination: { nextCursor: null, hasMore: false },
            meta: {
              accountsQueried: 1,
              accountsFailed: 1,
              failedAccounts: [{ error: 'X took too long.' }],
            },
          })
        if (z === '/comments/posts')
          return json({
            data: page(Object.keys(state.zComments)).map((id) => ({
              id,
              accountId: q.get('accountId'),
              commentCount: state.zComments[id].length,
            })),
            pagination: { nextCursor: null, hasMore: false },
          })
        if (z === '/comments' && req.method === 'POST') {
          const post = state.zPosts.find((x) =>
            [x.id, x.platforms[0].platformPostId].includes(body.postId),
          )
          if (!post) return json({ error: { code: 'not_found', message: 'Not found' } }, 404)
          const key = req.headers.get('idempotency-key')
          if (key && zAnswers.has(key)) return json(zAnswers.get(key), 201)
          const made = { id: `${body.accountId}:${post.id}:c${++seq}`, isReply: false }
          if (key) zAnswers.set(key, made)
          return json(made, 201)
        }
        if (z === '/comments') {
          // A comment's own replies (`allReplies` here) come in full only when asked for.
          const all: any[] = q.get('parentCommentId')
            ? state.zComments[q.get('postId') ?? ''].find(
                (x: any) => x.id === q.get('parentCommentId'),
              ).allReplies
            : (state.zComments[q.get('postId') ?? ''] ?? [])
          const next = Number(q.get('cursor') ?? 0) + Number(q.get('limit') ?? 25)
          const hasMore = next < all.length
          return json({
            data: all.slice(next - Number(q.get('limit') ?? 25), next),
            pagination: { nextCursor: hasMore ? String(next) : null, hasMore },
          })
        }
        if (/^\/comments\/[^/]+$/.test(z) && req.method === 'PATCH')
          return json({ id: decodeURIComponent(z.split('/')[2]), ...body })
        if (/^\/comments\/[^/]+$/.test(z) && req.method === 'DELETE')
          return json({ id: decodeURIComponent(z.split('/')[2]) })
        const reply = /^\/comments\/([^/]+)\/replies$/.exec(z)
        if (reply) {
          const key = req.headers.get('idempotency-key')!
          if (!zAnswers.has(key))
            zAnswers.set(key, { id: `${decodeURIComponent(reply[1])}:r${++seq}`, isReply: true })
          return json(zAnswers.get(key), 201)
        }
        if (z === '/metrics/accounts')
          return json({
            // The newest day has no count yet.
            data: [null, state.followers, state.followers - 5].map((followers, i) => ({
              date: `2026-12-0${9 - i}`,
              accountId: q.get('accountId'),
              metrics: { followers },
            })),
            pagination: { nextCursor: null, hasMore: false },
          })
        // How people find a business on Google: each page of searches is sorted on its own.
        if (q.get('groupBy') === 'keyword') {
          const second = q.get('cursor') === 'more'
          return json({
            data: (state.searches ?? [])
              .filter((_, i) => i >= 2 === second)
              .map(([dimension, n]) => ({
                breakdown: 'keyword',
                dimension,
                metrics: n ? { impressions: n } : { impressions: null, impressions_threshold: 15 },
              })),
            pagination: { nextCursor: second ? null : 'more', hasMore: !second },
          })
        }
        if (q.get('metrics')?.includes('CALL_CLICKS'))
          return json({
            data: state.searches ? state.business(q.get('fromDate')!, q.get('toDate')!) : [],
            pagination: { nextCursor: null, hasMore: false },
          })
        if (q.get('groupBy') === 'demographic') {
          const by = state.zAccounts.find((x) => x.id === q.get('accountId'))
          // TikTok tells shares of all followers.
          const count = (n: number) =>
            by?.platform === 'tiktok' ? { audience: n / 1000 } : { follower_demographics: n }
          return json({
            data: Object.entries(state.audience ?? {})
              .filter(([breakdown]) => q.get('breakdown')!.split(',').includes(breakdown))
              .flatMap(([breakdown, all]) =>
                all.map(([dimension, n]) => ({
                  breakdown,
                  dimension,
                  metrics: count(n),
                })),
              ),
            pagination: { nextCursor: null, hasMore: false },
          })
        }
        if (z === '/metrics/insights') {
          const { online } = state
          const there = new Intl.DateTimeFormat('en-US', {
            timeZone: 'America/Los_Angeles',
            hour: 'numeric',
            hourCycle: 'h23',
          })
          const date = new Date(Date.now() - 3 * 86400_000).toISOString().slice(0, 10)
          return json({
            data: !online
              ? []
              : Array.from({ length: 24 }, (_, h) => ({
                  date,
                  breakdown: 'hour',
                  dimension: there.format(new Date(`${date}T${String(h).padStart(2, '0')}:00Z`)),
                  dimensionId: null,
                  metrics: { online_followers: online(h) },
                })),
            pagination: { nextCursor: null, hasMore: false },
          })
        }
        if (z === '/metrics/posts')
          return json({
            data: (q.get('platformPostId') ?? '')
              .split(',')
              .filter((id) => state.zMetrics[id])
              .slice(0, Number(q.get('limit') ?? 50))
              .map((id) => ({
                platformPostId: id,
                syncStatus: state.zMetrics[id] === 'pending' ? 'pending' : 'synced',
                metrics: state.zMetrics[id] === 'pending' ? {} : state.zMetrics[id],
              })),
            pagination: { nextCursor: null, hasMore: false },
            ...(state.zOff && { meta: { analyticsOff: [{ code: 'X_ANALYTICS_NOT_ENABLED' }] } }),
          })
      }

      // A flow of your own, as in n8n: what it answers.
      if (host === 'n8n.example' && req.method === 'POST')
        return new Response(state.flow, { headers: { 'content-type': 'application/json' } })

      // Discord
      if (host === 'discord.com' && p.startsWith('/api/webhooks/')) {
        // A second webhook (112) has the same name, as webhooks named after the app do.
        const hook = /^\/api\/webhooks\/(111|112)\/dc-secret$/.exec(p)?.[1]
        const del = /^\/api\/webhooks\/(111|112)\/dc-secret\/messages\/\d+$/.test(p)
        if (del && req.method === 'DELETE') return new Response(null, { status: 204 })
        if (del && req.method === 'GET')
          return json({
            poll: {
              answers: state.pollVotes.map((_, i) => ({ answer_id: i + 1 })),
              // Answers without votes are left out, the most voted first.
              results: {
                answer_counts: state.pollVotes
                  .map((count, i) => ({ id: i + 1, count }))
                  .filter((x) => x.count)
                  .toReversed(),
              },
            },
          })
        if (del && req.method === 'PATCH') {
          state.edits.push({ on: 'discord', id: p.split('/').pop()!, text: body.content })
          return json({ id: p.split('/').pop() })
        }
        if (!hook) return json({ message: 'Invalid Webhook Token', code: 50027 }, 401)
        if (req.method === 'GET')
          return json({
            id: hook,
            name: 'Wingpost',
            avatar: null, // Discord's default picture
            channel_id: '222',
            guild_id: '333',
          })
        if (state.dcForum) {
          const payload = JSON.parse(String(body?.payload_json ?? '{}'))
          const thread = u.searchParams.get('thread_id')
          // A forum post opens a thread whose id is its first message's.
          if (payload.thread_name) {
            const id = String(9000 + ++seq)
            return json({ id, channel_id: id })
          }
          if (!thread)
            return json(
              {
                message: 'Webhooks posted to forum channels must have a thread_name or thread_id',
                code: 220001,
              },
              400,
            )
          return json({ id: String(9000 + ++seq), channel_id: thread })
        }
        return json({ id: String(9000 + ++seq), channel_id: '222' })
      }

      if (host === 'bsky.app')
        return new Response('<title>Ana (@ana.example)</title>', {
          headers: { 'content-type': 'text/html' },
        })

      // A public file host (also as files.example.com, a name typed without https://), with
      // redirects that point inside the network
      if (host === 'v5.airtableusercontent.com') return png()
      if (host === 'files.example' || host === 'files.example.com' || host === '192.168.1.9:5232') {
        // A picture, and the accounts' profile pictures.
        if (p.startsWith('/avatars/') && state.avatar) return new Response(state.avatar)
        if (p === '/dot.png' || p.startsWith('/avatars/')) return png()
        if (p === '/song.wav')
          return new Response(state.song, { headers: { 'content-type': 'audio/wav' } })
        if (p === '/article')
          return new Response(
            `<html><head><title>Fallback</title><meta property="og:title" content="Wingpost &amp; you&#x2014;at home &ndash; it&rsquo;s"><meta name="description" content="Self-hosted posting that's yours"><meta property="og:image" content="/dot.png"></head></html>`,
            { headers: { 'content-type': 'text/html' } },
          )
        if (p === '/watch')
          return new Response(
            '<title>A film</title><meta property="og:type" content="video.other"><meta property="og:image" content="/dot.png">',
            { headers: { 'content-type': 'text/html' } },
          )
        // An article on a plain WordPress, and what that says of it.
        if (p === '/oat-rye')
          return new Response(
            '<title>Oat &amp; rye &#8211; Ana bakes</title><link rel="alternate" title="oEmbed (JSON)" type="application/json+oembed" href="https://files.example/embed?a=1&#038;url=oat-rye" />',
            { headers: { 'content-type': 'text/html' } },
          )
        if (p === '/embed' && u.searchParams.get('url') === 'oat-rye')
          return json({ title: 'Oat &amp; rye', thumbnail_url: 'https://files.example/dot.png' })
        // On a blog that Bluesky knows. The second names an article that is not its own.
        if (p === '/letter' || p === '/copied-letter')
          return new Response(
            `<title>A letter</title><link rel="stylesheet" href="/a.css"><link rel="site.standard.publication" href="at://did:plc:blog/site.standard.publication/1"><link href='at://did:plc:blog/site.standard.document/letter' rel='site.standard.document'>`,
            { headers: { 'content-type': 'text/html' } },
          )
        if (p === '/hero')
          return new Response(
            '<meta property="og:title" content="Hero"><meta property="og:image" content="/hero.png">',
            { headers: { 'content-type': 'text/html' } },
          )
        if (p === '/hero.png' && state.heroPicture) return new Response(state.heroPicture)
        // A page with a description and no title.
        if (p === '/described')
          return new Response(
            `<html><head><meta name="description" content="Only a description"></head></html>`,
            { headers: { 'content-type': 'text/html' } },
          )
        if (p === '/moved')
          return new Response(null, { status: 302, headers: { location: '/dot.png' } })
        // An address with its accents as they are, as some servers send it.
        if (p === '/moved-accents')
          return new Response(null, {
            status: 302,
            headers: { location: Buffer.from('/bánh-mì').toString('latin1') },
          })
        if (decodeURI(p) === '/bánh-mì') return png()
        if (p === '/to-metadata')
          return new Response(null, {
            status: 302,
            headers: { location: 'http://169.254.169.254/latest/meta-data/' },
          })
        // The same, through NAT64 (64:ff9b::/96 holds the IPv4 address).
        if (p === '/to-nat64')
          return new Response(null, {
            status: 302,
            headers: { location: 'http://[64:ff9b::a9fe:a9fe]/latest/meta-data/' },
          })
        // A short link to an article on another site, whose picture's link is relative.
        if (p === '/short')
          return new Response(null, {
            status: 301,
            headers: { location: 'https://news.example/2026/post' },
          })
        const page = (body: BodyInit, type = 'text/html') =>
          new Response(body, { headers: { 'content-type': type } })
        // Over 1 MB: its tags are in the head, then a big body.
        if (p === '/big')
          return page(
            `<html><head><style>${'x'.repeat(1_200_000)}</style><meta property="og:title" content="Big page"></head><body>${'x'.repeat(2_000_000)}</body></html>`,
          )
        // An older site, in Windows-1252.
        if (p === '/latin')
          return page(
            Buffer.from('<title>Caf\xe9 cr\xe8me br\xfbl\xe9e</title>', 'latin1'),
            'text/html; charset=windows-1252',
          )
        // Minified: no quotes.
        if (p === '/unquoted')
          return page('<title>Fallback</title><meta property=og:title content=Unquoted>')
        // A blog, which names its feed, and what a test put in the feed.
        if (p === '/blog')
          return new Response(
            '<!doctype html><title>Notes</title><link rel="stylesheet" href="/a.css"><link rel="alternate" type="application/rss+xml" href="/blog/feed?a=1&amp;b=2">',
            { headers: { 'content-type': 'text/html' } },
          )
        const paged = state.feeds[`${p}?page=${u.searchParams.get('page')}`]
        if (paged) return new Response(paged, { headers: { 'content-type': 'application/json' } })
        if (state.feeds[p]) {
          // As most servers do: the same feed is not sent twice.
          const etag = `"${Bun.hash(state.feeds[p])}"`
          if (req.headers.get('if-none-match') === etag) return new Response(null, { status: 304 })
          return new Response(state.feeds[p], { headers: { 'content-type': 'text/xml', etag } })
        }
      }
      // Etsy shows its pages to no server, only the feed of each shop.
      if (host === 'www.etsy.com')
        return state.feeds[p]
          ? new Response(state.feeds[p], { headers: { 'content-type': 'text/xml' } })
          : new Response('Please enable JS', { status: 403 })
      if (host === 'news.example') {
        if (p === '/2026/post')
          return new Response(
            '<meta property="og:title" content="The real article"><meta property="og:image" content="/cover.png">',
            { headers: { 'content-type': 'text/html' } },
          )
        if (p === '/cover.png') return png()
      }

      // Web push endpoints
      if (host.includes('push.example') || host === 'hooks.slack.com')
        return new Response(null, { status: 201 })

      // Any page a post links to (platform calls do not say a program's name) is there.
      if (host !== 'files.example' && req.headers.get('user-agent') === 'Wingpost')
        return new Response('<p>A page</p>', { headers: { 'content-type': 'text/html' } })

      return json({ error: `mock: no route for ${req.method} ${host}${p}` }, 404)
    }
  }
  let line = Promise.resolve()
  type Relay = { host: string; challenge: string; who?: string }
  const server = Bun.serve({
    port: 0,
    /** A relay of Nostr. */
    websocket: {
      data: {} as Relay,
      close() {
        state.nostr.open--
      },
      open(ws) {
        state.nostr.open++
        if (state.nostr.private.includes(ws.data.host))
          ws.send(JSON.stringify(['AUTH', ws.data.challenge]))
      },
      message(ws, data) {
        const { events, refuse } = state.nostr
        const { host } = ws.data
        const [what, about, filter] = JSON.parse(String(data))
        const say = (...m: unknown[]) => void ws.send(JSON.stringify(m))
        if (what === 'AUTH') {
          const signed = about.tags.some((t: string[]) => t[1] === ws.data.challenge)
          if (signed && verifyEvent(about)) ws.data.who = about.pubkey
          return say('OK', about.id, !!ws.data.who, '')
        }
        const locked = state.nostr.private.includes(host) && !ws.data.who
        if (what === 'EVENT') {
          if (locked) return say('OK', about.id, false, 'auth-required: who are you?')
          state.nostr.told.push(about.content)
          if (refuse[host]) return say('OK', about.id, false, refuse[host])
          if (!verifyEvent(about)) return say('OK', about.id, false, 'invalid: bad signature')
          if (events.some((e) => e.id === about.id && e.on === host))
            return say('OK', about.id, true, 'duplicate: have it')
          const named = (e: Event) =>
            `${e.kind}:${e.pubkey}:${e.tags.find((t) => t[0] === 'd')?.[1]}`
          // The newest article with a name takes the place of the one before.
          if (about.kind === 30023)
            state.nostr.events = events.filter((e) => e.on !== host || named(e) !== named(about))
          if (about.kind === 5) {
            const gone = about.tags
              .filter((t: string[]) => /^[ea]$/.test(t[0]))
              .map((t: string[]) => t[1])
            const stay = (e: Event) =>
              e.pubkey !== about.pubkey || !(gone.includes(e.id) || gone.includes(named(e)))
            state.nostr.events = events.filter(stay)
          }
          state.nostr.events.push({ ...about, on: host })
          if (state.nostr.silent) return ws.close()
          return say('OK', about.id, true, '')
        }
        if (what === 'CLOSE') return
        if (locked) return say('CLOSED', about, 'auth-required: who are you?')
        const fits = (e: Event & { on: string }) =>
          e.on === host &&
          filter.kinds.includes(e.kind) &&
          (!filter.ids || filter.ids.includes(e.id)) &&
          (!filter.authors || filter.authors.includes(e.pubkey)) &&
          (!filter.since || e.created_at >= filter.since) &&
          (!filter.until || e.created_at <= filter.until) &&
          Object.entries(filter)
            .filter(([k]) => k[0] === '#')
            .every(([k, v]) => e.tags.some((t) => t[0] === k[1] && (v as string[]).includes(t[1])))
        const found = events.filter(fits).toSorted((a, b) => b.created_at - a.created_at)
        if (what === 'COUNT') return say('COUNT', about, { count: found.length })
        const limit = Math.min(filter.limit, state.nostr.most)
        for (const { on: _, ...e } of found.slice(0, limit)) say('EVENT', about, e)
        say('EOSE', about)
      },
    },
    fetch: async (req, server) => {
      if (req.headers.get('upgrade') === 'websocket') {
        const host = req.headers.get('x-upstream-host')!
        if (state.nostr.down.includes(host)) return new Response('', { status: 503 })
        const data: Relay = { host, challenge: crypto.randomUUID() }
        return server.upgrade(req, { data }) ? undefined : new Response('', { status: 400 })
      }
      // Meta downloads each file over it.
      const byMeta = req.method === 'POST' && /\/(media|threads)$/.test(new URL(req.url).pathname)
      const type = req.headers.get('content-type') ?? ''
      if (state.slowLineMs && (byMeta || /^(multipart|image)\//.test(type)))
        await (line = line.then(() => Bun.sleep(state.slowLineMs)))
      return onlyAsked(req, await answer(req))
    },
  })

  return {
    url: `http://127.0.0.1:${server.port}`,
    seen,
    fail,
    state,
    find: (pred: (s: Seen) => boolean) => seen.filter(pred),
    clear: () => {
      seen.length = 0
    },
    /** Runs out the Bluesky access token given out last, as the real server does after two hours. */
    expireBluesky: () => expiredAccess.add(`Bearer ${blueskyAccess}`),
    stop: () => server.stop(true),
  }
}

/**
 * A fake S3-compatible bucket store (path style: /<bucket>/<key>). Checks that requests are
 * signed with the expected access key (and region, when given, as AWS does); `fail` makes the
 * next requests answer with an error.
 */
export function startS3(accessKeyId = 'AKTEST', region?: string) {
  const objects = new Map<string, Uint8Array>()
  const types = new Map<string, string>()
  const uploads = new Map<string, Map<number, Uint8Array>>()
  // writes: objects stored, in one request or as a finished multipart upload. slowMs: a slow line.
  // failDeletes: deletes refused next; deleteMs: how long a delete takes.
  // refuse: the code and words every request is refused with. deny: what the key may not do.
  const state = {
    fail: 0,
    requests: 0,
    writes: 0,
    slowMs: 0,
    failDeletes: 0,
    deleteMs: 0,
    refuse: null as [code: string, message: string] | null,
    deny: null as 'write' | 'read' | 'list' | 'delete' | null,
    // The next request for a key like this waits until it is let go.
    hold: null as { key: RegExp; method: string; came: () => void; go: Promise<void> } | null,
  }
  const xml = (body: string, status = 200) =>
    new Response(`<?xml version="1.0" encoding="UTF-8"?>${body}`, {
      status,
      headers: { 'content-type': 'application/xml' },
    })
  const error = (code: string, status: number, message = code) =>
    xml(`<Error><Code>${code}</Code><Message>${message}</Message></Error>`, status)
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;')
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      state.requests++
      if (state.slowMs) await Bun.sleep(state.slowMs)
      const u = new URL(req.url)
      // A link made to share one file is signed in its address.
      const signed = u.searchParams.get('X-Amz-Credential')?.startsWith(`${accessKeyId}/`)
      if (
        !signed &&
        !(req.headers.get('authorization') ?? '').includes(`Credential=${accessKeyId}/`)
      )
        return error('InvalidAccessKeyId', 403)
      if (region && !req.headers.get('authorization')!.includes(`/${region}/s3/`))
        return error('AuthorizationHeaderMalformed', 400)
      if (state.refuse) return error(state.refuse[0], 403, state.refuse[1])
      if (state.fail > 0) {
        state.fail--
        return error('InternalError', 500)
      }
      const [, bucket, ...rest] = u.pathname.split('/')
      const key = decodeURIComponent(rest.join('/'))
      if (bucket !== 'wp-backups') return error('NoSuchBucket', 404)
      const { hold } = state
      if (hold?.key.test(key) && hold.method === req.method) {
        state.hold = null
        hold.came()
        await hold.go
      }
      const id = u.searchParams.get('uploadId')
      const lists = req.method === 'GET' && !key
      const does = { GET: lists ? 'list' : 'read', HEAD: 'read', DELETE: 'delete' }[req.method]
      if (state.deny === (does ?? 'write')) return error('AccessDenied', 403, 'Access Denied')
      if (lists) {
        const prefix = u.searchParams.get('prefix') ?? ''
        const all = [...objects]
          .filter(([k]) => k.startsWith(prefix))
          // With a delimiter, only what is right in that folder.
          .filter(
            ([k]) =>
              !u.searchParams.has('delimiter') ||
              !k.slice(prefix.length).includes(u.searchParams.get('delimiter')!),
          )
          .toSorted(([a], [b]) => a.localeCompare(b))
        // A long list comes in pages (of 1000 in real storage).
        const from = Number(u.searchParams.get('continuation-token') ?? 0)
        const items = all.slice(from, from + 2)
        const more = from + 2 < all.length
        return xml(
          `<ListBucketResult><Name>${bucket}</Name><Prefix>${esc(prefix)}</Prefix><KeyCount>${items.length}</KeyCount><MaxKeys>2</MaxKeys><IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${from + 2}</NextContinuationToken>` : ''}${items
            .map(
              ([k, v]) =>
                `<Contents><Key>${esc(k)}</Key><LastModified>${new Date().toISOString()}</LastModified><Size>${v.length}</Size><StorageClass>STANDARD</StorageClass></Contents>`,
            )
            .join('')}</ListBucketResult>`,
        )
      }
      if (req.method === 'POST' && u.searchParams.has('uploads')) {
        const uid = crypto.randomUUID()
        uploads.set(uid, new Map())
        return xml(
          `<InitiateMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${esc(key)}</Key><UploadId>${uid}</UploadId></InitiateMultipartUploadResult>`,
        )
      }
      if (req.method === 'PUT' && id) {
        uploads
          .get(id)!
          .set(Number(u.searchParams.get('partNumber')), new Uint8Array(await req.arrayBuffer()))
        return new Response(null, { headers: { etag: `"${crypto.randomUUID()}"` } })
      }
      if (req.method === 'POST' && id) {
        const parts = [...uploads.get(id)!].toSorted(([a], [b]) => a - b).map(([, v]) => v)
        // Cloudflare R2 takes only parts of one size, but for the last.
        if (parts.slice(1, -1).some((p) => p.length !== parts[0].length))
          return error('InvalidPart', 400)
        objects.set(key, new Uint8Array(Buffer.concat(parts)))
        state.writes++
        uploads.delete(id)
        return xml(
          `<CompleteMultipartUploadResult><Key>${esc(key)}</Key></CompleteMultipartUploadResult>`,
        )
      }
      if (req.method === 'DELETE' && id) {
        uploads.delete(id)
        return new Response(null, { status: 204 })
      }
      if (req.method === 'PUT') {
        objects.set(key, new Uint8Array(await req.arrayBuffer()))
        types.set(key, req.headers.get('content-type') ?? '')
        state.writes++
        return new Response(null, { headers: { etag: '"x"' } })
      }
      const obj = objects.get(key)
      if (req.method === 'DELETE') {
        await Bun.sleep(state.deleteMs)
        if (state.failDeletes > 0) {
          state.failDeletes--
          return error('InternalError', 500)
        }
        objects.delete(key)
        return new Response(null, { status: 204 })
      }
      if (!obj) return error('NoSuchKey', 404)
      if (req.method === 'HEAD')
        return new Response(null, { headers: { 'content-length': String(obj.length) } })
      return new Response(Buffer.from(obj), { headers: { 'content-type': types.get(key) ?? '' } })
    },
  })
  return {
    endpoint: `http://127.0.0.1:${server.port}`,
    bucket: 'wp-backups',
    accessKeyId,
    objects,
    state,
    stop: () => server.stop(true),
  }
}

/** Holds the next such request to the storage: `came` when it is there, `go` lets it through. */
export function holdNext(s3: ReturnType<typeof startS3>, method: 'GET' | 'PUT', key: RegExp) {
  const came = Promise.withResolvers<void>()
  const go = Promise.withResolvers<void>()
  s3.state.hold = { key, method, came: came.resolve, go: go.promise }
  return { came: came.promise, go: go.resolve }
}
