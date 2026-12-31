import { useQuery } from '@tanstack/react-query'
import * as React from 'react'

import { onChannel } from '../../app/platforms/count'
import { useApp, useRoute } from '../ctx'
import {
  accountName,
  api,
  orpc,
  pollPosts,
  type Post,
  postAt,
  postText,
  shortDate,
  type State,
  url,
  whenInText,
} from '../lib'
import { act, Icon, Seg, useUndo } from '../ui'
import { Thumb } from './Media'

/** The platforms whose profile is a grid of photos. */
const GRIDS: Record<string, string> = { instagram: 'Instagram', pixelfed: 'Pixelfed' }
/** The accounts whose profile can be looked at ahead of time. */
const profiles = (state: State) =>
  state.channels.filter((c) => c.enabled && c.account && !!GRIDS[c.look])

type View = 'week' | 'month' | 'grid' | 'list'
/** Week, Month, Grid (with an Instagram or Pixelfed account) and List, over the Calendar. */
export function Views({ value, pick }: { value: View; pick: (v: 'week' | 'month') => void }) {
  const { state } = useApp()
  const { go } = useRoute()
  return (
    <Seg<View>
      className="seg cal-views"
      label="Calendar view"
      value={value}
      options={[
        ['week', 'Week'],
        ['month', 'Month'],
        ...(profiles(state).length || value === 'grid'
          ? ([['grid', 'Grid']] as [View, string][])
          : []),
        ['list', 'List'],
      ]}
      onChange={(v) => (v === 'list' ? go('queue') : v === 'grid' ? go('grid') : pick(v))}
    />
  )
}

/** How the profile will look: the posts to come, then those that are out. */
export function Grid({ pick }: { pick: (v: 'week' | 'month') => void }) {
  const { state, tz, canWrite, compose } = useApp()
  const accounts = profiles(state)
  const [picked, setPicked] = React.useState('')
  const c = accounts.find((c) => c.id === picked) ?? accounts[0]
  const list = (status: ('scheduled' | 'publishing' | 'draft' | 'published')[], limit: number) => ({
    ...orpc.posts.list.queryOptions({
      input: { status, channels: [c?.id ?? ''], order: 'newest', limit },
    }),
    enabled: !!c,
    refetchInterval: pollPosts(state),
  })
  const ahead = useQuery(list(['scheduled', 'publishing', 'draft'], 300))
  const out = useQuery(list(['published'], 100))
  // What is on the profile now, made here or not.
  const now = useQuery({
    ...orpc.channels.profile.queryOptions({ input: { id: c?.id ?? '' } }),
    enabled: !!c && c.profile,
    retry: false,
    staleTime: 60_000,
  })
  const there = now.data
  const idThere = (p: Post) => p.targets.find((t) => t.channelId === c?.id)?.remoteId
  const made = [...(ahead.data ?? []), ...(out.data ?? [])]
    // A draft with no time has no place yet.
    .filter((p) => (p.status === 'published' ? idThere(p) : p.scheduledAt))
    .map((p) => ({ ...p, at: postAt(p), files: onChannel(c.id, p, p.media).files }))
    // One whose files were deleted here still has its picture there.
    .filter((p) => p.files.length > 0)
  const known = new Set(made.map(idThere))
  const cells = [
    ...made.filter(
      (p) =>
        // Not on the profile's grid.
        !p.story &&
        !p.trial &&
        !p.reelsOnly &&
        // Nor is one taken down there, and the grid ends with the oldest post read. One that just
        // went out may not be in the list yet.
        (p.status !== 'published' ||
          !there ||
          there.some((x) => x.id === idThere(p)) ||
          +p.at > now.dataUpdatedAt - 5 * 60_000),
    ),
    // Once it is known which of them were made here.
    ...((out.data && there) || []).filter((x) => !known.has(x.id)),
  ].toSorted((a, b) => +b.at - +a.at)
  const [drag, setDrag] = React.useState<string | null>(null)
  const [over, setOver] = React.useState<string | null>(null)
  const undo = useUndo()
  const end = () => {
    setDrag(null)
    setOver(null)
  }
  async function trade(id: string, other: string) {
    end()
    const swap = () => api.posts.swap({ id, with: other })
    await act(swap(), (p) =>
      undo(
        `Traded times: it goes out ${whenInText(p.scheduledAt!, tz)}`,
        () => void act(swap(), 'Traded back'),
      ),
    )
  }
  return (
    <>
      <div className="cal-tool">
        {accounts.length > 1 ? (
          <label className="showfor">
            <span className="muted small">Profile of</span>
            <select className="input" value={c.id} onChange={(e) => setPicked(e.target.value)}>
              {accounts.map((c) => (
                <option key={c.id} value={c.id}>
                  {accountName(c)}
                </option>
              ))}
            </select>
          </label>
        ) : (
          c && <div className="cal-range">{accountName(c)}</div>
        )}
        <span className="grow"></span>
        <Views value="grid" pick={pick} />
      </div>
      <p className="muted small">
        How the profile will look, the newest first.
        {canWrite && ' Drag a post onto another to trade their times.'}
        {(!c?.profile || (now.isError && !there)) && ' Only posts made in Wingpost are here.'}
      </p>
      {!c ? (
        <div className="empty">No Instagram or Pixelfed account is on.</div>
      ) : ahead.data && out.data && !now.isLoading && !cells.length ? (
        <div className="empty">No post with a photo or video yet.</div>
      ) : (
        <ol className="igrid" aria-label="Profile grid">
          {cells.map((p) => {
            if (!('targets' in p))
              return (
                <li key={p.id}>
                  <a
                    className="ig-cell"
                    role={p.url ? undefined : 'img'}
                    href={p.url}
                    target="_blank"
                    rel="noreferrer"
                    aria-label={`On ${GRIDS[c.look]} since ${whenInText(p.at, tz)}`}
                  >
                    <There src={url(`profile/${c.id}/${p.id}`)} video={p.video} />
                    {p.several && <Several />}
                  </a>
                </li>
              )
            const isOut = p.status === 'published'
            const when = whenInText(p.at, tz)
            const mine = canWrite && p.status === 'scheduled'
            return (
              <li key={p.id}>
                <button
                  type="button"
                  className={`ig-cell${isOut ? '' : ' ig-next'}${over === p.id ? ' ig-over' : ''}`}
                  aria-label={`${isOut ? 'Published' : p.status === 'draft' ? 'Draft for' : 'Goes out'} ${when}: ${postText(p)}`}
                  title={when}
                  onClick={() => compose({ id: p.id })}
                  draggable={mine}
                  onDragStart={(e) => {
                    e.dataTransfer.effectAllowed = 'move'
                    e.dataTransfer.setData('text/plain', p.id)
                    setDrag(p.id)
                  }}
                  onDragEnd={end}
                  onDragOver={(e) => {
                    if (!drag || !mine || drag === p.id) return
                    e.preventDefault()
                    setOver(p.id)
                  }}
                  onDragLeave={() => setOver(null)}
                  onDrop={(e) => {
                    e.preventDefault()
                    if (drag && mine && drag !== p.id) void trade(drag, p.id)
                  }}
                >
                  <Thumb m={p.files[0]} size={20} />
                  {p.files.length > 1 && <Several />}
                  {!isOut && (
                    <span className="ig-when">
                      {p.status === 'draft' && 'Draft, '}
                      {shortDate(p.at, tz)}
                    </span>
                  )}
                </button>
              </li>
            )
          })}
        </ol>
      )}
    </>
  )
}

const Several = () => (
  <span className="ig-many">
    <Icon n="copy" size={14} />
  </span>
)

/** The picture of a post on the profile that was not made here. */
function There({ src, video }: { src: string; video: boolean }) {
  const [none, setNone] = React.useState(false)
  if (none) return <Icon n={video ? 'video' : 'image'} size={20} />
  return (
    <>
      <img className="thumb" src={src} alt="" loading="lazy" onError={() => setNone(true)} />
      {video && (
        <span className="thumb-video">
          <Icon n="video" size={20} />
        </span>
      )}
    </>
  )
}
