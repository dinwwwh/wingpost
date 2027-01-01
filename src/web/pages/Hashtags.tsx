import { useQuery } from '@tanstack/react-query'

import { plainName } from '../../app/from-channel'
import { tagsIn } from '../../app/platforms/count'
import { orpc } from '../lib'
import { type Naming, putIn } from './People'

const MOST = 8

/** Hashtags of your other posts on these channels that begin as the one being typed: picked, it is put in whole. */
export function Hashtags({
  at,
  channels,
  onDone,
}: {
  at: Naming
  channels: { id: string }[]
  onDone: () => void
}) {
  const { data = [] } = useQuery({
    ...orpc.posts.hashtags.queryOptions({ input: { channels: channels.map((c) => c.id) } }),
    staleTime: 60_000,
  })
  const typed = plainName(at.words)
  const { value } = at.box
  const there = new Set(tagsIn(value.slice(0, at.start) + value.slice(at.end)).map(plainName))
  const tags = data
    .filter((tag) => plainName(tag).startsWith(`#${typed}`) && !there.has(plainName(tag)))
    .slice(0, MOST)
  if (!tags.length || (tags.length === 1 && tags[0] === `#${at.words}`)) return null
  return (
    <div className="people" role="group" aria-label="Your hashtags">
      {tags.map((tag) => (
        <button
          key={tag}
          type="button"
          className="btn sm"
          onClick={() => {
            putIn(at, tag)
            onDone()
          }}
        >
          <span className="one-line">{tag}</span>
        </button>
      ))}
    </div>
  )
}

/** Topics of your other posts on these channels, the last used first. */
export function Topics({
  channels,
  now,
  onPick,
}: {
  channels: string[]
  now: string
  onPick: (topic: string) => void
}) {
  const { data = [] } = useQuery(orpc.posts.topics.queryOptions({ input: { channels } }))
  const others = data.filter((topic) => topic !== now)
  if (!others.length) return null
  return (
    <div className="people" role="group" aria-label="Topics you used">
      {others.map((topic) => (
        <button key={topic} type="button" className="btn sm" onClick={() => onPick(topic)}>
          <span className="one-line">{topic}</span>
        </button>
      ))}
    </div>
  )
}
