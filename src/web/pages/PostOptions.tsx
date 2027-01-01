import { useQuery } from '@tanstack/react-query'
import * as React from 'react'

import { BACKGROUND_MAX, BACKGROUND_NAMES, BACKGROUNDS } from '../../app/backgrounds'
import { LIKES_DAYS } from '../../app/liked'
import { MAX_SUMMARY } from '../../app/platforms/count'
import {
  type Button,
  BUTTON_NAMES,
  BUTTONS,
  type Remove,
  type ReplyFrom,
  type Repost,
  SENSITIVE,
  type Sensitive,
  VISIBILITY,
  type Visibility,
} from '../../app/platforms/types'
import { andList } from '../../core/words'
import { filesPerPart, names, orpc, type State } from '../lib'
import { Icon, Switch, Tile } from '../ui'
import type { M, Options } from '../unsent'
import { howSoon, WordFields } from './AutoAnswer'
import { EventFields } from './EventFields'
import { Hashtags, Topics } from './Hashtags'
import { LabelFields } from './Labels'
import { ListPicker } from './ListPicker'
import { MusicPicker } from './MusicPicker'
import { type Naming, naming } from './People'
import { PollFields } from './PollFields'

type Channel = State['channels'][number]
type Option = {
  id: Exclude<keyof Options, 'repeat' | 'repeatUntil' | 'repeatTexts'>
  name: string
  on: boolean
  /** The post can have it, as it stands and with the channels picked. */
  can: boolean
  /** What it is when switched on. */
  fresh: Options[keyof Options]
  /** The channels that take it: once on, the post goes only there. */
  only?: Channel[]
  /** Once on, the preview shows one of these channels. */
  see?: Channel[]
  /** The channels it changes something on, where neither of these says so. */
  by?: Channel[]
}

/** The options behind More options, as they are shown: in the order of `optionsOf`. */
const GROUPS: [name: string, Option['id'][]][] = [
  [
    'The post',
    [
      'carousel',
      'finish',
      'bioLink',
      'music',
      'sound',
      'trial',
      'reelsOnly',
      'commentPrompt',
      'playlist',
      'board',
      'category',
      'newsletter',
      'button',
      'event',
      'original',
      'asArticle',
      'summary',
      'topic',
      'background',
      'noCard',
      'textAbove',
      'silent',
      'ping',
    ],
  ],
  ['People', ['collabs', 'tags', 'visibility', 'replyFrom']],
  ['To declare', ['warning', 'sensitive', 'ai', 'paid']],
  [
    'Afterwards',
    ['storyToo', 'igStory', 'pin', 'repost', 'likedComment', 'wordAnswer', 'removeAfter'],
  ],
  ['Only for you', ['labels', 'note']],
]

const LATER = (
  <>
    <option value="8">8 hours after it is out</option>
    <option value="24">1 day after it is out</option>
    <option value="72">3 days after it is out</option>
    <option value="168">1 week after it is out</option>
  </>
)

/** What a post can have besides its words and files: a button each, and once on, a part of its own. */
export function optionsOf(
  o: Options,
  channels: Channel[],
  media: M[],
  partOut: boolean,
  /** Out where fewer people than everyone can be let in: who can see it stays as sent. */
  seen: boolean,
  /** Channels that would show a preview of a link in it. */
  linked: Channel[],
  /** Channels where @everyone in it can notify people. */
  loud: Channel[],
): Option[] {
  const { story } = o
  const got = (c: Channel) =>
    media.filter((m) => !m.skip?.includes(c.id) && !(m.part && o.noThread.includes(c.id)))
  const reel = (c: Channel) => {
    const files = got(c)
    return !story && files.length === 1 && files[0].kind === 'video'
  }
  const polls = channels.filter((c) => c.poll)
  // With files on Instagram, without elsewhere: those on later posts of a thread are not beside it.
  const pollFits = polls.filter(
    (c) => !!c.poll!.files === got(c).some((m) => !m.part || !filesPerPart(c.threads)),
  )
  const stories = channels.filter((c) => c.story)
  const swipes = channels.filter(
    (c) => c.carousel && got(c).length > 1 && got(c).every((m) => m.kind === 'image'),
  )
  const invites = channels.filter((c) => c.collaborators)
  const tags = channels.filter((c) => c.tags)
  const tries = channels.filter((c) => c.trial && reel(c))
  const offGrid = channels.filter((c) => c.reelsOnly && reel(c))
  const prompts = channels.filter((c) => c.commentPrompt)
  const hides = channels.filter((c) => c.visibility)
  const lists = channels.filter((c) => c.playlist)
  const boards = channels.filter((c) => c.board)
  const filed = channels.filter((c) => c.category)
  const mailed = channels.filter((c) => c.newsletter)
  const buttons = channels.filter((c) => c.button)
  const events = channels.filter((c) => c.event)
  const plays = channels.filter((c) => c.music && reel(c))
  const sounds = channels.filter((c) => c.sound)
  const copies = channels.filter((c) => c.original)
  const summed = channels.filter((c) => c.summary)
  const liked = channels.filter((c) => c.likedComment)
  const answers = channels.filter((c) => c.wordAnswer)
  const articles = channels.filter((c) => c.asArticle)
  const topics = channels.filter((c) => c.topic)
  const colours = channels.filter((c) => c.background && !got(c).length)
  const warns = channels.filter((c) => c.warning)
  const covers = channels.filter((c) => c.sensitive)
  // A trial reel is shared with nobody.
  const canTry = o.collabs === null && tries.length > 0
  const list: Omit<Option, 'on'>[] = [
    {
      id: 'fc',
      name: 'First comment',
      // A post takes one comment.
      can: !story && o.likedComment === null && channels.some((c) => c.firstComment),
      fresh: '',
      by: channels.filter((c) => c.firstComment),
    },
    {
      id: 'poll',
      name: 'Poll',
      can: !story && !partOut && (media.length ? pollFits : polls).length > 0,
      fresh: { options: [], days: 1 },
      only: pollFits.length ? pollFits : polls,
    },
    {
      id: 'story',
      name: 'Story',
      can: !o.poll && !partOut && stories.length > 0,
      fresh: true,
      only: stories,
    },
    {
      id: 'storyText',
      name: 'Show the text on Instagram',
      can: story && channels.some((c) => c.storyText),
      fresh: true,
    },
    {
      id: 'carousel',
      name: 'Carousel on LinkedIn',
      can: !story && swipes.length > 0,
      fresh: true,
      see: swipes,
    },
    {
      id: 'finish',
      name: 'Finish it in the TikTok app',
      can: channels.some((c) => c.finish),
      fresh: true,
      see: channels.filter((c) => c.finish),
    },
    {
      id: 'bioLink',
      name: 'Link on your links page',
      can: !story && channels.some((c) => c.bioLink),
      fresh: '',
      see: channels.filter((c) => c.bioLink),
    },
    { id: 'music', name: 'Music on Instagram', can: plays.length > 0, fresh: {}, see: plays },
    { id: 'sound', name: 'Music on TikTok', can: sounds.length > 0, fresh: {}, see: sounds },
    { id: 'trial', name: 'Trial reel', can: canTry, fresh: true, see: tries },
    {
      id: 'reelsOnly',
      name: 'Reels tab only',
      // A trial reel is not on the grid either.
      can: !(canTry && o.trial) && offGrid.length > 0,
      fresh: true,
      see: offGrid,
    },
    {
      id: 'commentPrompt',
      name: 'Comment prompt',
      // Instagram puts one thing under a caption: this or a poll.
      can: !story && !o.poll && prompts.length > 0,
      fresh: true,
      see: prompts,
    },
    {
      id: 'playlist',
      name: 'Playlist',
      can: lists.length > 0,
      fresh: '',
      see: lists,
    },
    { id: 'board', name: 'Board on Pinterest', can: boards.length > 0, fresh: '', see: boards },
    { id: 'category', name: 'Category', can: filed.length > 0, fresh: '', see: filed },
    {
      id: 'newsletter',
      name: 'Newsletter on Ghost',
      can: mailed.length > 0,
      fresh: '',
      see: mailed,
    },
    {
      id: 'button',
      name: 'Button on Google',
      // An offer has its own.
      can: !(events.length && o.event?.offer) && buttons.length > 0,
      fresh: 'book',
      see: buttons,
    },
    {
      id: 'event',
      name: 'Event or offer on Google',
      can: events.length > 0,
      fresh: { offer: false, title: '', from: '', start: '', to: '', end: '', code: '', terms: '' },
      see: events,
    },
    {
      id: 'original',
      name: 'Link of the original',
      can: copies.length > 0,
      fresh: '',
      see: copies,
    },
    {
      id: 'asArticle',
      name: 'Long article',
      can: !story && articles.length > 0,
      fresh: true,
      see: articles,
    },
    {
      id: 'summary',
      name: 'Summary',
      can: !story && summed.length > 0,
      fresh: '',
      see: summed,
    },
    {
      id: 'topic',
      name: 'Topic on Threads',
      can: !story && topics.length > 0,
      fresh: '',
      see: topics,
    },
    {
      id: 'background',
      name: 'Background on Facebook',
      can: !story && colours.length > 0,
      fresh: 'blue',
      see: colours,
    },
    {
      id: 'noCard',
      name: 'No link preview',
      can: !story && linked.some((c) => c.noCard),
      fresh: true,
      see: linked.filter((c) => c.noCard),
    },
    {
      id: 'textAbove',
      name: 'Text above the files',
      can: !story && channels.some((c) => c.textAbove && got(c).length > 0),
      fresh: true,
      see: channels.filter((c) => c.textAbove),
    },
    {
      id: 'silent',
      name: 'Send silently',
      can: !story && channels.some((c) => c.silent),
      fresh: true,
      by: channels.filter((c) => c.silent),
    },
    {
      id: 'ping',
      name: 'Notify the server',
      can: !story && loud.length > 0,
      fresh: true,
      see: loud,
    },
    {
      id: 'collabs',
      name: 'Collaborators',
      can: !story && !(canTry && o.trial) && invites.length > 0,
      fresh: '',
      see: invites,
    },
    { id: 'tags', name: 'Tag people', can: tags.length > 0, fresh: '', see: tags },
    {
      id: 'visibility',
      name: 'Who can see it',
      can: hides.length > 0 && !(seen && o.visibility === null),
      fresh: hides.some((c) => c.visibility?.unlisted) ? 'unlisted' : 'private',
      see: hides,
    },
    {
      id: 'replyFrom',
      name: 'Who can reply',
      can: !story && channels.some((c) => c.replyFrom),
      fresh: channels.some((c) => c.replyFrom?.includes('following')) ? 'following' : 'nobody',
      by: channels.filter((c) => c.replyFrom),
    },
    {
      id: 'warning',
      name: 'Content warning',
      can: !story && warns.length > 0,
      fresh: '',
      see: warns,
    },
    {
      id: 'sensitive',
      name: 'Sensitive photos',
      can: !story && media.length > 0 && covers.length > 0,
      fresh: 'nudity',
      see: covers,
    },
    {
      id: 'ai',
      name: 'Made with AI',
      can: channels.some(saysAi(media)),
      fresh: true,
      by: channels.filter(saysAi(media)),
    },
    {
      id: 'paid',
      name: 'Paid partnership',
      can: !story && channels.some((c) => c.paid),
      fresh: true,
      by: channels.filter((c) => c.paid),
    },
    {
      id: 'storyToo',
      name: 'Also as a story',
      can: !story && stories.some((c) => got(c).length > 0),
      fresh: true,
      by: stories,
    },
    {
      id: 'igStory',
      name: 'Story from Threads',
      can: !story && channels.some((c) => c.igStory),
      fresh: true,
      by: channels.filter((c) => c.igStory),
    },
    {
      id: 'pin',
      name: 'Pin it',
      can: !story && channels.some((c) => c.pin),
      fresh: true,
      by: channels.filter((c) => c.pin),
    },
    {
      id: 'repost',
      name: 'Repost',
      can: !story && channels.some((c) => c.repost),
      fresh: 24,
      by: channels.filter((c) => c.repost),
    },
    {
      id: 'likedComment',
      name: 'Comment once it is liked',
      can: !story && o.fc === null && liked.length > 0,
      fresh: { text: '', likes: 20 },
      by: liked,
    },
    {
      id: 'wordAnswer',
      name: 'Auto-answer',
      can: !story && answers.length > 0,
      fresh: { word: '', answer: '' },
      by: answers,
    },
    {
      id: 'removeAfter',
      name: 'Delete it later',
      can: !story && channels.some((c) => c.removeAfter),
      fresh: 168,
      by: channels.filter((c) => c.removeAfter),
    },
    { id: 'labels', name: 'Labels', can: true, fresh: '' },
    { id: 'note', name: 'Note to yourself', can: !story, fresh: '' },
  ]
  return list.map((x) => ({
    ...x,
    on: x.id === 'ai' ? (o.ai ?? media.some((m) => m.ai)) : o[x.id] !== null && o[x.id] !== false,
  }))
}

/** Which of these channels show a label, and which have none. */
/** Where the post is labelled as made with AI: one of words alone only where those are too (dev.to). */
const saysAi = (media: M[]) => (c: Channel) => c.ai === 'words' || (!!c.ai && media.length > 0)

const labelled = (channels: Channel[], has: (c: Channel) => boolean) => {
  const none = channels.filter((c) => !has(c))
  return `Labelled on ${names(channels.filter(has))}${
    none.length ? `; ${names(none)} ${none.length > 1 ? 'take' : 'takes'} no label` : ''
  }.`
}

/** Where a link shows a preview that an app cannot leave out. */
const CARDS = ['x', 'mastodon', 'threads', 'facebook', 'linkedin']

const SHOWS: Record<Sensitive, string> = {
  suggestive: 'Suggestive',
  nudity: 'Nudity that is not sexual, such as art',
  adult: 'Sexual',
  graphic: 'Violence or blood',
}

type Adding = { list: Option[]; channels: Channel[]; onAdd: (x: Option) => void }

/** A button for each option that is off. One for only a few of the channels shows which. */
export const AddOptions = ({ list, channels, onAdd }: Adding) =>
  list.map((x) => {
    const on = x.by ?? x.only ?? x.see ?? channels
    const some = on.length > 0 && on.length < channels.length
    const looks = [...new Map(on.map((c) => [c.look, c])).values()]
    return (
      <button
        key={x.id}
        id={`add-${x.id}`}
        type="button"
        className="btn sm"
        title={some ? `Only for ${names(on)}` : undefined}
        onClick={() => onAdd(x)}
      >
        <Icon n="plus" /> {x.name}
        {some &&
          looks.length <= 3 &&
          !/ (on|in the) [A-Z]/.test(x.name) &&
          looks.map((c) => <Tile key={c.id} id={c.platform} short={c.short} size="xs" />)}
      </button>
    )
  })

/** The same for the many, a row for each kind. */
export const AllOptions = ({ list, channels, onAdd }: Adding) => (
  <div className="opt-groups">
    {GROUPS.map(([name, ids]) => {
      const these = list.filter((x) => ids.includes(x.id))
      return (
        these.length > 0 && (
          <div key={name} className="cm-row" role="group" aria-label={name}>
            <span className="muted small">{name}</span>
            <AddOptions list={these} channels={channels} onAdd={onAdd} />
          </div>
        )
      )
    })}
  </div>
)

const Usernames = ({
  label,
  hint = '@username, @username',
  value,
  readOnly,
  onChange,
}: {
  label: string
  hint?: string
  value: string
  readOnly: boolean
  onChange: (typed: string) => void
}) => (
  <input
    className="input"
    type="text"
    aria-label={label}
    placeholder={hint}
    autoCapitalize="none"
    autoCorrect="off"
    spellCheck={false}
    value={value}
    readOnly={readOnly}
    onChange={(e) => onChange(e.target.value)}
  />
)

/** Who of those invited to share a post that is out said yes. */
function Joined({ id }: { id: string }) {
  const { data = [] } = useQuery(orpc.posts.joined.queryOptions({ input: { id } }))
  const [yes, open] = [true, false].map((x) =>
    data.filter((c) => c.yes === x).map((c) => `@${c.name}`),
  )
  if (!data.length) return null
  return (
    <p className="small">
      {[
        yes.length && `${andList(yes)} accepted.`,
        open.length && `Still to answer: ${andList(open)}.`,
      ]
        .filter(Boolean)
        .join(' ')}
    </p>
  )
}

/** A part of the composer for each option that is on: its switch takes it off. */
export function PostOptions({
  options,
  o,
  set,
  off,
  channels,
  readOnly,
  id: post,
  out,
  partOut,
  seen,
  silent,
}: {
  /** Of a post that is saved. */
  id?: string
  options: Option[]
  o: Options
  set: (change: Partial<Options>) => void
  off: (x: Option) => void
  channels: Channel[]
  readOnly: boolean
  /** The post is out: what it went out with, without what each option does. */
  out: boolean
  partOut: boolean
  seen: boolean
  /** Its files are photos, which have no sound. */
  silent: boolean
}) {
  const body = (id: Option['id']): React.ReactNode => {
    switch (id) {
      case 'fc': {
        const under = channels.filter((c) => c.firstComment && !c.byHand)
        const hand = channels.filter((c) => c.byHand)
        const no = channels.filter((c) => !c.firstComment)
        return (
          <>
            <label className="sr" htmlFor="cm-fc">
              First comment text
            </label>
            <div className="fc-box">
              <FirstComment
                channels={channels}
                value={o.fc!}
                readOnly={readOnly}
                onChange={(fc) => set({ fc })}
              />
            </div>
            <p className="muted small">
              {under.length > 0 && `Goes under the post on ${names(under)} as soon as it is out. `}
              {hand.length > 0 &&
                `On ${names(hand)}, it is there to copy when it is time to post. `}
              {no.length > 0 &&
                `${names(no)} ${no.length > 1 ? 'take' : 'takes'} no first comment.`}
            </p>
          </>
        )
      }
      case 'poll': {
        const polls = channels.filter((c) => c.poll)
        // Those that show the question on its own, and those that end a poll when they like.
        const asks = polls.filter((c) => c.poll!.question)
        const ends = polls.filter((c) => c.poll!.ownEnd)
        return (
          <>
            <PollFields
              poll={o.poll!}
              most={Math.min(10, ...polls.map((c) => c.poll!.options))}
              timed={ends.length < polls.length || !polls.length}
              readOnly={readOnly || partOut}
              onChange={(poll) => set({ poll })}
            />
            {!readOnly && (asks.length > 0 || ends.length > 0) && (
              <p className="muted small">
                {asks.length > 0 && `The last line of the post is the question on ${names(asks)}. `}
                {ends.length > 0 && `On ${names(ends)} the platform decides when it ends.`}
              </p>
            )}
          </>
        )
      }
      case 'story':
        return (
          <p className="muted small">
            Shows for 24 hours on Instagram and Facebook. Several photos or videos go out one after
            another.
          </p>
        )
      case 'storyText':
        return (
          <p className="muted small">
            Instagram puts the text above on each photo or video of the story. Links in it cannot be
            pressed.
          </p>
        )
      case 'storyToo':
        return (
          <>
            <select
              className="input"
              aria-label="When the story follows"
              value={o.storyAfter ?? ''}
              disabled={readOnly}
              onChange={(e) =>
                set({ storyAfter: (Number(e.target.value) || null) as Repost | null })
              }
            >
              <option value="">As soon as the post is out</option>
              {LATER}
            </select>
            <p className="muted small">
              Its first photo or video follows as a story for 24 hours on{' '}
              {names(channels.filter((c) => c.story))}, a post of its own in the Queue. One that
              follows later reminds people of an offer.
            </p>
          </>
        )
      case 'igStory':
        return (
          <p className="muted small">
            Instagram shows the post from Threads as a story for 24 hours, words alone too, on the
            account linked to your Threads profile.
          </p>
        )
      case 'carousel':
        return (
          <p className="muted small">
            The photos become pages to swipe through, titled with the first line of the post.
            LinkedIn shows no alt text on them.
          </p>
        )
      case 'collabs':
        return (
          <>
            <Usernames
              label="Instagram usernames"
              value={o.collabs!}
              readOnly={readOnly}
              onChange={(collabs) => set({ collabs })}
            />
            {out && <Joined id={post!} />}
            <p className="muted small">
              Up to 3 public Instagram accounts. Once they accept, the post is on their profile too.
            </p>
          </>
        )
      case 'tags':
        return (
          <>
            <Usernames
              label="People to tag"
              value={o.tags!}
              readOnly={readOnly}
              onChange={(tags) => set({ tags })}
            />
            <p className="muted small">
              Up to 20 public Instagram accounts, tagged on the first photo or video.
            </p>
          </>
        )
      case 'trial':
        return (
          <p className="muted small">
            Instagram shows it only to people who do not follow you, and to your followers too if it
            does well. Your account needs about 200 followers.
          </p>
        )
      case 'reelsOnly':
        return (
          <p className="muted small">
            On Instagram, the video is under Reels but not on the grid of your profile.
          </p>
        )
      case 'commentPrompt':
        return (
          <p className="muted small">
            Instagram asks people to answer your text in the comments. A question works best.
          </p>
        )
      case 'visibility': {
        // Of a reminder, the person says so where they post it.
        const everyone = channels.filter((c) => !c.byHand && !c.visibility?.[o.visibility!])
        return (
          <>
            <select
              className="input"
              aria-label="Who can see it"
              value={o.visibility!}
              disabled={readOnly || seen}
              onChange={(e) => set({ visibility: e.target.value as Visibility })}
            >
              {VISIBILITY.filter(
                (v) => v === o.visibility || channels.some((c) => c.visibility?.[v]),
              ).map((v) => (
                <option key={v} value={v}>
                  {v === 'private' ? 'Private' : 'Unlisted'}
                </option>
              ))}
            </select>
            {channels.map((c) => {
              const whom = c.visibility?.[o.visibility!]
              return (
                whom && (
                  <p key={c.id} className="muted small">
                    {c.name}: {whom}
                  </p>
                )
              )
            })}
            {everyone.length > 0 && (
              <p className="muted small">Everyone sees it on {names(everyone)}.</p>
            )}
          </>
        )
      }
      case 'playlist':
      case 'board':
      case 'category':
      case 'newsletter':
        return (
          <ListPicker
            of={id}
            channels={channels.filter((c) => c[id])}
            value={o[id]!}
            readOnly={readOnly}
            onChange={(name) => set({ [id]: name })}
          />
        )
      case 'button':
        return (
          <>
            <select
              className="input"
              aria-label="Button on Google"
              value={o.button!}
              disabled={readOnly}
              onChange={(e) => set({ button: e.target.value as Button })}
            >
              {BUTTONS.map((b) => (
                <option key={b} value={b}>
                  {BUTTON_NAMES[b]}
                </option>
              ))}
            </select>
            <p className="muted small">
              {o.button === 'call'
                ? 'It calls the phone number of your business.'
                : 'It leads to the first link in the text.'}
            </p>
          </>
        )
      case 'event':
        return (
          <EventFields event={o.event!} readOnly={readOnly} onChange={(event) => set({ event })} />
        )
      case 'music':
        return (
          <>
            <MusicPicker
              channel={channels.find((c) => c.music)!.id}
              music={o.music?.id ? o.music : null}
              readOnly={readOnly}
              onChange={(song) => set({ music: song ?? {} })}
            />
            <p className="muted small">
              Plays with the video on Instagram. These are the songs Instagram lets other apps use.
            </p>
          </>
        )
      case 'sound':
        return (
          <>
            <MusicPicker
              channel={channels.find((c) => c.sound)!.id}
              music={o.sound?.id ? o.sound : null}
              readOnly={readOnly}
              alone={silent}
              onChange={(song) => set({ sound: song ?? {} })}
            />
            <p className="muted small">
              Plays on TikTok. These are the songs in its charts that a business may use. Photos
              without one get a song TikTok picks.
            </p>
          </>
        )
      case 'replyFrom': {
        const from = o.replyFrom!
        const does = channels.filter((c) => c.replyFrom?.includes(from))
        // Instagram can only turn comments off.
        const closed = does.filter((c) => c.replyFrom!.length === 1)
        const open = does.filter((c) => !closed.includes(c))
        const more = channels.some((c) => c.replyFrom?.includes('following'))
        const named = open.filter((c) => from === 'nobody' && c.look !== 'bluesky')
        // X has no choice for followers.
        const all =
          from === 'followers'
            ? channels.filter((c) => c.replyFrom?.includes('following') && !does.includes(c))
            : []
        return (
          <>
            <select
              className="input"
              aria-label="Who can reply"
              value={from}
              disabled={readOnly}
              onChange={(e) => set({ replyFrom: e.target.value as ReplyFrom })}
            >
              {(more || from !== 'nobody') && (
                <>
                  <option value="following">People you follow</option>
                  {(from === 'followers' ||
                    channels.some((c) => c.replyFrom?.includes('followers'))) && (
                    <option value="followers">People who follow you</option>
                  )}
                  <option value="mentioned">People you mention in the post</option>
                </>
              )}
              <option value="nobody">Nobody</option>
            </select>
            <p className="muted small">
              {open.length > 0 && `On ${names(open)}, for the whole thread. You can always reply. `}
              {named.length > 0 && `On ${names(named)}, people you mention still can. `}
              {all.length > 0 && `Everyone can on ${names(all)}, which has no such choice. `}
              {closed.length > 0 && `On ${names(closed)}, comments are turned off.`}
              {!does.length && !all.length && 'Nothing changes on these channels.'}
            </p>
          </>
        )
      }
      case 'original':
        return (
          <>
            <input
              className="input"
              type="text"
              inputMode="url"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              aria-label="Link of the original"
              placeholder="https://yourblog.com/article"
              maxLength={2000}
              value={o.original!}
              readOnly={readOnly}
              onChange={(e) => set({ original: e.target.value })}
            />
            <p className="muted small">
              For an article that was on another website first. Search engines then send people
              there, not to its copy on {names(channels.filter((c) => c.original))}.
            </p>
          </>
        )
      case 'asArticle':
        return (
          <p className="muted small">
            On {names(channels.filter((c) => c.asArticle))}, it is an article of up to 70,000
            characters: the first line is the title, and headings, lists and quotes show. The first
            photo that you do not place in the text is its cover. A video cannot go with it.
            {channels.some((c) => c.asArticle?.look === 'bluesky-article') &&
              ' On Bluesky, your post has a card that opens it on leaflet.pub.'}
          </p>
        )
      case 'summary':
        return (
          <>
            <textarea
              className="input"
              rows={3}
              aria-label="Summary"
              placeholder="Three days of work, two minutes of reading."
              maxLength={MAX_SUMMARY}
              value={o.summary!}
              readOnly={readOnly}
              onChange={(e) => set({ summary: e.target.value })}
            />
            <p className="muted small">
              Shows under the title in lists of articles and in search results, on{' '}
              {names(channels.filter((c) => c.summary))}. Without one, the first words show there.
            </p>
          </>
        )
      case 'topic':
        return (
          <>
            <input
              className="input"
              type="text"
              aria-label="Topic on Threads"
              placeholder="Book Threads"
              maxLength={51}
              value={o.topic!}
              readOnly={readOnly}
              onChange={(e) => set({ topic: e.target.value })}
            />
            {!readOnly && (
              <Topics
                channels={channels.filter((c) => c.topic).map((c) => c.id)}
                now={o.topic!}
                onPick={(topic) => set({ topic })}
              />
            )}
            <p className="muted small">
              Shows beside your name, and helps people who follow the topic find the post. Without
              one, the first hashtag in the text is the topic.
            </p>
          </>
        )
      case 'background':
        return (
          <>
            <div className="swatches" role="group" aria-label="Background on Facebook">
              {BACKGROUND_NAMES.map((b) => (
                <button
                  key={b}
                  type="button"
                  title={BACKGROUNDS[b].name}
                  aria-label={BACKGROUNDS[b].name}
                  aria-pressed={o.background === b}
                  disabled={readOnly}
                  style={{ background: BACKGROUNDS[b].css }}
                  onClick={() => set({ background: b })}
                />
              ))}
            </div>
            <p className="muted small">
              For text of up to {BACKGROUND_MAX} characters, with no photos or video. A link shows
              no preview.
            </p>
          </>
        )
      case 'labels':
        return (
          <LabelFields
            value={o.labels!}
            readOnly={readOnly}
            onChange={(labels) => set({ labels })}
          />
        )
      case 'note':
        return (
          <>
            <textarea
              className="input"
              aria-label="Note to yourself"
              placeholder="Add the song, tag the shop"
              rows={2}
              maxLength={1000}
              value={o.note!}
              readOnly={readOnly}
              onChange={(e) => set({ note: e.target.value })}
            />
            <p className="muted small">
              Never sent.
              {channels.some((c) => c.byHand) && ' You see it again when it is time to post.'}
            </p>
          </>
        )
      case 'pin': {
        const on = channels.filter((c) => c.pin)
        const has = (id: string) => on.some((c) => c.platform === id)
        return (
          <p className="muted small">
            On {names(on)}, at the top as soon as it is out.
            {has('bluesky') && ' On Bluesky it takes the place of the one pinned now.'}
            {has('mastodon') && ' Most Mastodon servers have room for five.'}
            {has('telegram') &&
              ' On Telegram the bot needs the right to edit messages of others, in a group to pin messages.'}
          </p>
        )
      }
      case 'repost':
        return (
          <>
            <select
              className="input"
              aria-label="Repost it"
              value={o.repost!}
              disabled={readOnly}
              onChange={(e) => set({ repost: Number(e.target.value) as Repost })}
            >
              {LATER}
            </select>
            <p className="muted small">
              On {names(channels.filter((c) => c.repost))}, by itself, so people who missed it see
              it.
            </p>
          </>
        )
      case 'likedComment': {
        const { text, likes } = o.likedComment!
        const on = channels.filter((c) => c.likedComment)
        const not = channels.filter((c) => !c.likedComment)
        const cost = on.find((c) => c.likesCost)?.likesCost
        return (
          <>
            <div className="fc-box">
              <textarea
                className="ed-text"
                aria-label="Comment once it is liked"
                value={text}
                readOnly={readOnly}
                onChange={(e) => set({ likedComment: { likes, text: e.target.value } })}
                placeholder="A link or an offer, once people like the post"
              />
            </div>
            <label className="liked-at">
              Goes under the post at{' '}
              <input
                className="input"
                type="number"
                inputMode="numeric"
                min={1}
                max={1_000_000}
                value={likes || ''}
                readOnly={readOnly}
                onChange={(e) =>
                  set({ likedComment: { text, likes: Math.trunc(Number(e.target.value)) || 0 } })
                }
              />{' '}
              {likes === 1 ? 'like' : 'likes'}
            </label>
            <p className="muted small">
              By itself on {names(on)}, each by its own likes, during its first {LIKES_DAYS} days.
              {!!not.length && ` Not on ${names(not)}.`}
              {cost && ` ${cost}`}
            </p>
          </>
        )
      }
      case 'wordAnswer': {
        const plan = o.wordAnswer!
        const on = channels.filter((c) => c.wordAnswer)
        const x = channels.filter((c) => c.replies && c.linkCost)
        return (
          <>
            <WordFields plan={plan} set={(wordAnswer) => set({ wordAnswer })} readOnly={readOnly} />
            <p className="muted small">
              Everyone who says the word in a comment on {names(on)} gets this answer, once and by
              itself. Ask for the word in your post.{howSoon(on)}
              {!!x.length && ` Not on ${names(x)}, where each answer costs up to $0.20.`}
            </p>
          </>
        )
      }
      case 'removeAfter': {
        const hand = channels.filter((c) => !c.removeAfter)
        return (
          <>
            <select
              className="input"
              aria-label="Delete it later"
              value={o.removeAfter!}
              disabled={readOnly}
              onChange={(e) => set({ removeAfter: Number(e.target.value) as Remove })}
            >
              <option value="24">1 day after it is out</option>
              <option value="72">3 days after it is out</option>
              <option value="168">1 week after it is out</option>
              <option value="720">30 days after it is out</option>
            </select>
            <p className="muted small">
              By itself, on its channels and here, such as an offer that ends.
              {!!hand.length &&
                ` On ${names(hand)} only you can delete it: you are told when it is time.`}
            </p>
          </>
        )
      }
      case 'warning': {
        const warn = channels.filter((c) => c.warning)
        return (
          <>
            <input
              className="input"
              type="text"
              aria-label="Content warning"
              placeholder="Film spoilers"
              maxLength={500}
              value={o.warning!}
              readOnly={readOnly}
              onChange={(e) => set({ warning: e.target.value })}
            />
            <p className="muted small">
              {names(warn)} {warn.length > 1 ? 'show' : 'shows'} these words, and the rest once
              someone opens it.
            </p>
          </>
        )
      }
      case 'sensitive': {
        const covers = channels.filter((c) => c.sensitive)
        const open = channels.filter((c) => !c.sensitive && !c.byHand)
        return (
          <>
            <select
              className="input"
              aria-label="What they show"
              value={o.sensitive!}
              disabled={readOnly}
              onChange={(e) => set({ sensitive: e.target.value as Sensitive })}
            >
              {SENSITIVE.map((v) => (
                <option key={v} value={v}>
                  {SHOWS[v]}
                </option>
              ))}
            </select>
            <p className="muted small">
              {names(covers)} {covers.length > 1 ? 'cover' : 'covers'} the photos and videos until
              someone opens them.
              {open.length > 0 && ` ${names(open)} ${open.length > 1 ? 'do' : 'does'} not.`}
            </p>
          </>
        )
      }
      case 'silent': {
        const phones = channels.filter((c) => c.silent && c.look !== 'youtube')
        return (
          <p className="muted small">
            {phones.length > 0 &&
              `On ${names(phones)}, it arrives without a sound on people’s phones. `}
            {channels.some((c) => c.look === 'youtube') &&
              'YouTube sends your subscribers no notification of the video.'}
          </p>
        )
      }
      case 'ping':
        return (
          <p className="muted small">
            On Discord, @everyone notifies all members of the server, and @here those who are
            online.
          </p>
        )
      case 'noCard': {
        const shows = channels.filter((c) => !c.noCard && CARDS.includes(c.look))
        return (
          <p className="muted small">
            On {names(channels.filter((c) => c.noCard))}, a link shows as text only, without the
            page’s picture and title.
            {shows.length > 0 &&
              ` ${names(shows)} ${shows.length > 1 ? 'show' : 'shows'} the preview all the same.`}
          </p>
        )
      }
      case 'finish':
        return (
          <p className="muted small">
            On {names(channels.filter((c) => c.finish))}, it is not posted for you. At its time it
            waits in the inbox of the TikTok app and you get a notification: add a sound and the
            text there, then post it. A cover and labels are set there too.
          </p>
        )
      case 'bioLink':
        return (
          <>
            <input
              className="input"
              type="url"
              aria-label="Link on your links page"
              placeholder="https://"
              value={o.bioLink!}
              readOnly={readOnly}
              onChange={(e) => set({ bioLink: e.target.value })}
            />
            <p className="muted small">
              Links in the text cannot be pressed on {names(channels.filter((c) => c.bioLink))}. On
              your links page, the photo of this post leads here. Left empty, it leads to the first
              link in the text of any channel.
            </p>
          </>
        )
      case 'textAbove':
        return (
          <p className="muted small">
            On {names(channels.filter((c) => c.textAbove))}, the text goes above the photos and
            videos, not below them.
            {channels.some((c) => c.look === 'telegram') &&
              ' On Telegram, one over 1,024 characters still follows as a message of its own.'}
          </p>
        )
      case 'ai': {
        const by = options.find((x) => x.id === 'ai')!.by!
        // Meta said so on December 2, 2026.
        const meta = by.filter((c) => ['instagram', 'facebook'].includes(c.look))
        return (
          <p className="muted small">
            {o.ai === null
              ? 'The file says it was made with AI. '
              : channels.some((c) => c.ai === 'words')
                ? 'For an article written with AI, or a photo or video that looks real but was made with it. '
                : 'For a photo or video that looks real but was made with AI. '}
            {meta.length > 0 &&
              `Without the label, it is not recommended to new people on ${names(meta)}. `}
            {labelled(channels, (c) => by.includes(c))}
          </p>
        )
      }
      case 'paid': {
        const brands = channels.filter((c) => c.brands)
        return (
          <>
            {brands.length > 0 && (
              <Usernames
                label="The brand on Instagram (optional)"
                hint="@brand on Instagram (optional)"
                value={o.brands ?? ''}
                readOnly={readOnly}
                onChange={(brands) => set({ brands })}
              />
            )}
            <p className="muted small">
              For a post a brand pays you for. {labelled(channels, (c) => c.paid)}
              {channels.some((c) => !c.paid) && ' Say it in the text there.'}
              {brands.length > 0 &&
                ' Instagram names up to 2 brands with a Business or Creator account, once they agree.'}
            </p>
          </>
        )
      }
    }
  }
  return options.map((x) => {
    // A story and a poll stay what the post is, whatever its channels.
    const main = x.id === 'story' || x.id === 'poll'
    return (
      x.on &&
      (x.can || main) && (
        <div key={x.id} id={`x-${x.id}`} className={out ? 'cm-sec cm-sent' : 'cm-sec'}>
          <div className="cm-label">
            <span>{x.name}</span>
            {/* Out already: a story stays one, a poll as it was asked, and who can see it. */}
            {!out && (
              <Switch
                on
                onChange={() => off(x)}
                label={x.name}
                disabled={readOnly || (partOut && main) || (seen && x.id === 'visibility')}
              />
            )}
          </div>
          {body(x.id)}
        </div>
      )
    )
  })
}

function FirstComment({
  channels,
  value,
  readOnly,
  onChange,
}: {
  channels: { id: string }[]
  value: string
  readOnly: boolean
  onChange: (value: string) => void
}) {
  const [at, setAt] = React.useState<Naming | null>(null)
  return (
    <>
      <textarea
        id="cm-fc"
        className="ed-text"
        value={value}
        readOnly={readOnly}
        onChange={(e) => {
          onChange(e.target.value)
          setAt(naming(e.target))
        }}
        placeholder="A link, a source or a call to action"
      />
      {at?.sign === '#' && value.slice(at.start, at.end) === `#${at.words}` && (
        <Hashtags at={at} channels={channels} onDone={() => setAt(null)} />
      )}
    </>
  )
}
