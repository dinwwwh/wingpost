import { keepPreviousData, useQuery } from '@tanstack/react-query'
import * as React from 'react'

import { wordings } from '../../app/auto-answer'
import { labelsIn, MAX_LABEL } from '../../app/labels'
import { withoutMarkdown } from '../../app/markdown'
import { cut, tidyThread } from '../../app/platforms/count'
import {
  changeSlots,
  daysText,
  slotDays,
  slotLabel,
  slotOf,
  slotTime,
  WEEKDAYS,
  withDefault,
} from '../../app/time'
import { Bars, Chips, setQueuePaused, ShowFor, useApp, useRoute } from '../ctx'
import {
  accountName,
  addDays,
  api,
  canPost,
  clock,
  dayInText,
  dayLabel,
  hoursText,
  hoursThere,
  names,
  newKey,
  orpc,
  ownClock,
  parts,
  placeOf,
  plural,
  pollPosts,
  type Post,
  postsByDay,
  postText,
  PST,
  refresh,
  repeatText,
  startOf,
  type State,
  today,
  tzLabel,
  whenInText,
  willNot,
  yourTurn,
} from '../lib'
import { planRows, saveSheet } from '../sheet'
import {
  act,
  ConfirmButton,
  Find,
  Icon,
  Seg,
  StateMark,
  Switch,
  Tile,
  toastUndo,
  useFocusNew,
  useKept,
  useMinute,
  useOneAtATime,
  useSettled,
} from '../ui'
import { LabelThese } from './Labels'
import { Thumb } from './Media'
import { Photos } from './Photos'
import { PlansOut, SharePlan } from './Shared'
import { Sheet } from './Sheet'

type OpenTime = { time: string; label?: string; channels: string[] }
type F = 'scheduled' | 'draft' | 'published' | 'failed'
/** Posts listed at first, and added by each Show more. */
const PAGE = 100
const FILTERS: [F, string][] = [
  ['scheduled', 'Scheduled'],
  ['draft', 'Drafts'],
  ['published', 'Published'],
  ['failed', 'Failed'],
]
const filterNow = () => {
  const f = new URLSearchParams(location.search).get('filter')
  return FILTERS.find(([k]) => k === f)?.[0] ?? 'scheduled'
}

/** What someone sent its preview said last, of the post as it is now. */
const news = (p: Post) => {
  const last = p.remarks.at(-1)
  return last?.now ? last : null
}

export function Queue() {
  const {
    state,
    tz,
    compose,
    canFull,
    canWrite,
    canDraft,
    showChannels,
    showLabel,
    show,
    setShow,
  } = useApp()
  const group = state.groups.find((g) => show === `g:${g.id}`)
  const { go } = useRoute()
  useMinute()
  const [filter, setFilter] = React.useState(filterNow)
  // Back and Forward, from the drafts to what was open before.
  React.useEffect(() => {
    const f = () => setFilter(filterNow())
    addEventListener('popstate', f)
    return () => removeEventListener('popstate', f)
  }, [])
  // Analytics opens them, next to the hours that do best.
  const [sharing, setSharing] = React.useState(false)
  const [slotsOpen, setSlotsOpen] = React.useState(() =>
    new URLSearchParams(location.search).has('times'),
  )
  const [sheet, setSheet] = React.useState(false)
  const [words, setWords] = useKept('words', '')
  const find = useSettled(words).trim() || undefined
  // How many posts are listed; another tab or other channels start again from the first page.
  const listKey = `${filter} ${show} ${find}`
  const [shown, setShown] = useKept('shown', { key: listKey, limit: PAGE })
  const limit = shown.key === listKey ? shown.limit : PAGE
  // Published posts are listed newest first, days and posts alike. Drafts: those planned by their
  // time, then the others newest first.
  const order = filter === 'published' ? 'newest' : filter === 'draft' ? 'next' : undefined
  const those: Parameters<typeof api.posts.list>[0] = {
    // A post being deleted stays with the published ones until it is down everywhere.
    status:
      filter === 'scheduled'
        ? ['scheduled', 'publishing']
        : filter === 'published'
          ? ['published', 'deleting']
          : [filter],
    channels: showChannels ?? undefined,
    label: showLabel ?? undefined,
    q: find,
    order,
  }
  const q = useQuery({
    ...orpc.posts.list.queryOptions({ input: { ...those, limit } }),
    // Publishing never changes a draft, so the Drafts tab need not look more often.
    refetchInterval: filter === 'draft' ? 30_000 : pollPosts(state),
    // The list stays while more of it loads; another tab or channel starts empty.
    placeholderData: limit > PAGE ? keepPreviousData : undefined,
  })
  const focusNew = useFocusNew('.qrow', q.isPlaceholderData)
  const byDay = postsByDay(q.data ?? [], tz)
  const t = today(tz)
  // Free posting times in the Scheduled list, in one request: under each coming day with posts,
  // and under the next 7 days even with none (as far as the posts listed so far reach).
  const last = [...byDay.keys()].at(-1) ?? t
  const all = !!q.data && q.data.length < limit
  // Once the posts are there: else today is asked for and shown alone first.
  const openDates =
    q.data && filter === 'scheduled' && canDraft && !find
      ? [
          ...new Set([
            ...[...byDay.keys()].filter((d) => d >= t),
            ...Array.from({ length: 7 }, (_, i) => addDays(t, i)).filter((d) => all || d <= last),
          ]),
        ].toSorted()
      : []
  const open = useQuery({
    ...orpc.posts.openTimes.queryOptions({
      input: { dates: openDates.slice(0, 100), channels: showChannels ?? undefined },
    }),
    enabled: openDates.length > 0,
    // A time taken meanwhile (by an agent, in another tab) or passed is offered no more.
    refetchInterval: pollPosts(state),
  })
  const free = Object.values(open.data ?? {}).flatMap((ts) => ts.flatMap((o) => o.channels))
  const some = show !== 'all' || !!find
  const { data: best } = useQuery({
    ...orpc.analytics.bestHours.queryOptions(),
    enabled: slotsOpen,
  })
  const shownCounts = useQuery({
    ...orpc.posts.counts.queryOptions({
      input: { channels: showChannels ?? undefined, label: showLabel ?? undefined, q: find },
    }),
    enabled: some,
    refetchInterval: pollPosts(state),
  })
  // Counts for the posts on show; none until they load, so no tab shows another scope's count.
  const shownAll = some ? shownCounts.data : state.counts
  const counts = shownAll && {
    ...shownAll,
    scheduled: shownAll.scheduled + shownAll.publishing,
    published: shownAll.published + shownAll.deleting,
  }
  // Days with posts, and coming days with only open times.
  const days = [...new Set([...byDay.keys(), ...openDates.filter((d) => open.data?.[d]?.length)])]
    .toSorted((a, b) => (order ? 0 : a.localeCompare(b)))
    .map((d) => [d, byDay.get(d) ?? []] as const)
  const on = state.channels.filter(
    (c) => c.enabled && (!showChannels || showChannels.includes(c.id)),
  )
  // Those found by a word or a label that have a time can move together, or be copied once they are out.
  const waiting = filter === 'scheduled' || filter === 'draft'
  const planned =
    filter !== 'failed' && (find || showLabel)
      ? (q.data ?? []).flatMap((p) => (p.publishedAt || p.scheduledAt ? p.id : []))
      : []
  const pick = (f: F) => {
    setFilter(f)
    history.replaceState(
      history.state,
      '',
      location.pathname + (f === 'scheduled' ? '' : `?filter=${f}`),
    )
  }
  const retryAll = (ids: string[], later: boolean) =>
    act(api.posts.retryAll({ ids, later }), ({ retried, why }) =>
      [
        !retried
          ? 'No post is tried again.'
          : later
            ? `${plural(retried, 'post')} moved to the next free posting times.`
            : state.queuePaused
              ? `The queue is paused: ${plural(retried, 'post')} will go out when you resume it.`
              : `Trying ${plural(retried, 'post')} again.`,
        ...why,
      ].join(' '),
    )
  /** All of them, also those not listed yet. */
  const download = () =>
    act(api.posts.list({ ...those, limit: Number.MAX_SAFE_INTEGER }), (all) => {
      saveSheet(`plan-${t}.csv`, planRows(all, state.channels, tz))
      return `Saved ${plural(all.length, 'post')}`
    })
  /** Those of which someone sent a link said so, as they are now. */
  const good = (q.data ?? []).filter((p) => news(p)?.ok)
  const scheduleAll = (ids: string[]) =>
    act(api.posts.scheduleAll({ ids }), ({ done, left, why }) =>
      [
        done
          ? `Scheduled ${left ? `${done} of ` : ''}${plural(done + left, 'post')}.`
          : 'No post is scheduled.',
        ...(done && state.queuePaused ? ['The queue is paused: resume it to publish.'] : []),
        ...why,
      ].join(' '),
    )
  // A post trades times with the one before it. Not among posts found by their words: the one before
  // may be out of sight.
  const canMove = filter === 'scheduled' && canWrite && !find && (q.data?.length ?? 0) > 1
  const before = (id: string) => {
    const i = q.data!.findIndex((p) => p.id === id)
    const other = q.data![i - 1]
    // Two at one time have nothing to trade.
    return other?.status === 'scheduled' && +other.scheduledAt! < +q.data![i].scheduledAt!
      ? other.id
      : null
  }
  const moved = React.useRef<string>(null)
  // Until the list is fresh, a second press would trade with the same post: back again.
  const [, oneMove] = useOneAtATime()
  const sooner = (id: string) =>
    oneMove(async () => {
      const other = before(id)
      if (!other) return
      moved.current = id
      await act(
        api.posts.swap({ id, with: other }),
        (p) => `Moved up: it goes out ${whenInText(p.scheduledAt!, tz)}`,
      )
    })
  // Moved to another day, its button is a new one: the keyboard goes along.
  React.useEffect(() => {
    const id = moved.current
    // Once: a later change of the list never takes anyone back to it.
    moved.current = null
    if (id && document.activeElement === document.body)
      document.getElementById(`sooner-${id}`)?.focus()
  }, [q.data])
  const removeDrafts = (ids: string[]) =>
    act(api.posts.removeDrafts({ ids }), ({ deleted }) => {
      const said = `Deleted ${plural(deleted.length, 'draft')}`
      if (!deleted.length || deleted.length > 500) return said
      const back = { posts: deleted, of: 'deleted' as const, key: newKey() }
      toastUndo(
        said,
        () =>
          void act(
            api.posts.saveDrafts(back),
            deleted.length > 1 ? 'The drafts are back' : 'The draft is back',
          ),
      )
    })
  return (
    <div className="queue">
      <p className="print-only">
        {PST[filter]} posts,{' '}
        {showLabel ??
          (showChannels
            ? names(state.channels.filter((c) => showChannels.includes(c.id)))
            : 'all channels')}
        {find && `, with “${find}”`}. Times are in {tzLabel(tz)}.
      </p>
      <div className="qtool">
        <Seg
          value={filter}
          options={FILTERS.map(([f, l]) => [
            f,
            <>
              {l} {counts && <span className="count">{counts[f]}</span>}
            </>,
          ])}
          onChange={pick}
          label="Filter posts"
        />
        <span className="grow"></span>
        <ShowFor />
        <button
          type="button"
          className="btn sm"
          aria-expanded={slotsOpen}
          onClick={() => setSlotsOpen(!slotsOpen)}
        >
          <Icon n="clock" /> Posting times
        </button>
        <Seg<'week' | 'list'>
          label="View"
          value="list"
          options={[
            ['week', 'Week'],
            ['list', 'List'],
          ]}
          onChange={(v) => {
            if (v !== 'week') return
            // The Calendar opens in the view it had last: Week asks for the week.
            try {
              localStorage.setItem('cal:view', 'week')
            } catch {}
            go('')
          }}
        />
      </div>
      <div className="qfind">
        <Find value={words} onChange={setWords} what="posts" max={500} />
        {canWrite && group && (filter === 'scheduled' || filter === 'draft') && (
          <button type="button" className="btn sm" onClick={() => setSharing(true)}>
            <Icon n="globe" /> {group.shared ? 'Plan shared' : 'Share plan'}
          </button>
        )}
      </div>
      {sharing && group && (
        <SharePlan key={group.id} group={group} onClose={() => setSharing(false)} />
      )}
      <Bars failed={filter !== 'failed'} review={() => pick('failed')} />
      {sheet && <Sheet onClose={() => setSheet(false)} />}
      {slotsOpen && (
        <section className="qslots" aria-label="Posting times">
          <div className="qs-head">
            <h3>Posting times</h3>
            <span className="muted small grow">
              "Add to queue" puts a post in the next free time for its channels. A time with a label
              is kept for posts with that label. Times are in {tzLabel(tz)}, unless a channel has a
              time zone of its own (Settings › Channels).
            </span>
            <span className="muted small">{state.queuePaused ? 'Paused' : 'Running'}</span>
            <Switch
              on={!state.queuePaused}
              // Not all at once: a post can still be published by hand.
              onChange={(on) => setQueuePaused(!on, 'later')}
              label="Queue is running"
              disabled={!canFull}
            />
          </div>
          {canFull && on.length > 1 && (
            <div className="qs-row">
              <span className="qs-ch">{showChannels ? 'These channels' : 'All channels'}</span>
              <div className="qs-times">
                <AddTime
                  name={showChannels ? 'these channels' : 'all channels'}
                  onAdd={(add) =>
                    void act(
                      Promise.all(on.map(({ id }) => api.channels.setPostingTimes({ id, add }))),
                      `Added ${slotName(add)} to ${on.length} channels`,
                    )
                  }
                />
              </div>
            </div>
          )}
          {on.map((c) => (
            <SlotRow key={c.id} c={c} best={best?.[c.id]} />
          ))}
          {canFull && <OldTimes on={on} />}
          {!on.length && (
            <p className="muted small">Turn on a channel in Settings to give it posting times.</p>
          )}
        </section>
      )}
      {q.data && !byDay.size && (
        <div className="empty">
          {find ? (
            `No ${PST[filter].toLowerCase()} post has these words.`
          ) : filter !== 'failed' ? (
            'Nothing here yet.'
          ) : show !== 'all' && state.counts.failed ? (
            // Only some posts are shown: another one failed.
            <>
              {plural(state.counts.failed, 'post')} failed{' '}
              {showLabel ? 'without this label' : 'on other channels'}.{' '}
              <button type="button" className="link" onClick={() => setShow('all')}>
                {showLabel ? 'Show all posts' : 'Show all channels'}
              </button>
            </>
          ) : (
            'Nothing failed. Good.'
          )}{' '}
          {canDraft && !find && filter !== 'failed' && (
            <button type="button" className="link" onClick={() => compose()}>
              Write a post
            </button>
          )}
          {canFull && !find && filter !== 'failed' && on.length > 0 && (
            <>
              {' or '}
              <button type="button" className="link" onClick={() => go('settings/planning?source')}>
                make some from your blog
              </button>
            </>
          )}
        </div>
      )}
      {filter === 'failed' && canWrite && byDay.size > 0 && q.data!.length > 1 && (
        <div className="qmore qretry">
          <ConfirmButton
            className="btn sm"
            again={`Click again to publish ${q.data!.length} posts now`}
            onConfirm={() =>
              void retryAll(
                q.data!.map((p) => p.id),
                false,
              )
            }
          >
            Retry these {q.data!.length} now
          </ConfirmButton>
          <button
            type="button"
            className="btn sm"
            onClick={() =>
              void retryAll(
                q.data!.map((p) => p.id),
                true,
              )
            }
          >
            Retry at the next free times
          </button>
          <span className="muted small">Once what was wrong is fixed.</span>
        </div>
      )}
      {filter === 'draft' && canDraft && q.data && (
        <div className="qmore qretry">
          {!find && (
            <button type="button" className="btn sm" onClick={() => setSheet(true)}>
              <Icon n="grid" /> Bring in a plan
            </button>
          )}
          {!find && <Photos channels={on.filter(canPost)} />}
          {canWrite && q.data.length > 1 && (
            <ConfirmButton
              className="btn sm"
              again={`Click again to schedule ${q.data.length} posts`}
              onConfirm={() => void scheduleAll(q.data.map((p) => p.id))}
            >
              Schedule these {q.data.length}
            </ConfirmButton>
          )}
          {canWrite && good.length > 0 && good.length < q.data.length && (
            <ConfirmButton
              className="btn sm"
              again={`Click again to schedule ${plural(good.length, 'post')}`}
              onConfirm={() => void scheduleAll(good.map((p) => p.id))}
            >
              {good.length === 1
                ? 'Schedule the one that looks good'
                : `Schedule the ${good.length} that look good`}
            </ConfirmButton>
          )}
          {q.data.length > 1 && (
            <ConfirmButton
              className="ghost danger"
              again={`Click again to delete ${q.data.length} drafts`}
              onConfirm={() => void removeDrafts(q.data.map((p) => p.id))}
            >
              Delete these {q.data.length}
            </ConfirmButton>
          )}
          {canWrite && q.data.length > 1 && (
            <span className="muted small">
              Scheduled at the time each has, or at the next free posting time.
            </span>
          )}
        </div>
      )}
      {(find || planned.length > 0) && canWrite && !!q.data?.length && (
        <details className="cd-setup qchange">
          <summary>
            {q.data.length === 1 ? 'Change this post' : `Change these ${q.data.length}`}
          </summary>
          {counts && q.data.length < counts[filter] && (
            <p className="muted small">
              Only the {q.data.length} listed here. Press Show more under them for the rest.
            </p>
          )}
          {find && waiting && (
            <Found find={find} ids={q.data.map((p) => p.id)} draft={filter === 'draft'} />
          )}
          {planned.length > 0 && <MoveThese ids={planned} out={!waiting} />}
          {find && <LabelThese key={listKey} items={q.data} what="post" put={api.posts.label} />}
        </details>
      )}
      {days.map(([date, list]) => (
        <section key={date} className={list.length ? 'qg' : 'qg bare'}>
          <div className="qg-head">
            <div className="row">
              <span className="qg-label" role="heading" aria-level={3}>
                {date ? dayLabel(date, tz) : 'No time yet'}
              </span>
              {/* Today, Tomorrow and Yesterday also show the date. */}
              {[addDays(t, -1), t, addDays(t, 1)].includes(date) && (
                <span className="muted small">
                  {parts(date).mon} {parts(date).num}
                </span>
              )}
            </div>
            {list.length > 0 && <span className="muted small">{plural(list.length, 'post')}</span>}
          </div>
          {list.length > 0 && (
            <div className="qg-list">
              {list.map((p) => (
                <div key={p.id} className="qline">
                  <button type="button" className="qrow" onClick={() => compose({ id: p.id })}>
                    {date && <span className="qr-time">{clock(p.at.time)}</span>}
                    <span className="qr-body">
                      <span className="qr-text">{postText(p)}</span>
                      <WholePost p={p} />
                      <span className="qr-meta">
                        {p.channels.length > 0 ? (
                          <span className="chs">
                            <Chips ids={p.channels} />
                          </span>
                        ) : (
                          <span className="muted small">No channel yet</span>
                        )}
                        {/* What the first words do not show. */}
                        {p.story && <span>Story</span>}
                        {p.poll && <span>Poll</span>}
                        {p.repeat && (
                          <span>
                            {repeatText(p.repeat)}
                            {p.repeatUntil && ` until ${dayInText(p.repeatUntil, tz)}`}
                            {p.repeatTexts && `, ${p.repeatTexts.length + 1} wordings in turn`}
                          </span>
                        )}
                        {!p.story && parted(p) > 1 && <span>Thread of {parted(p)}</span>}
                        {p.media.length > 0 && <span>{mediaLabel(p.media)}</span>}
                        {p.labels.map((l) => (
                          <span key={l} className="lb">
                            {l}
                          </span>
                        ))}
                        {/* Failed, or held to try again later ("Trying again at 3:22 AM"). */}
                        {(p.status === 'failed' || p.status === 'scheduled') && p.failReason && (
                          <span className={`why ${willNot(p) ? 'tnote danger' : 'muted small'}`}>
                            {ownClock(p.failReason)}
                          </span>
                        )}
                        {p.status !== 'published' && news(p) && (
                          <span>
                            {news(p)!.ok
                              ? 'Looks good to them'
                              : news(p)!.words
                                ? 'They wrote another text'
                                : 'They ask for a change'}
                          </span>
                        )}
                        {/* What is left to do, such as why it did not go out by itself. */}
                        {p.status !== 'published' && p.note && (
                          <span className="muted small">{cut(p.note, 160)}</span>
                        )}
                        {/* An AI agent's, or another device's. */}
                        {p.status === 'draft' &&
                          p.createdBy &&
                          p.createdBy !== state.actor.name && (
                            <span className="muted small">Written by {p.createdBy}</span>
                          )}
                      </span>
                    </span>
                    {p.media.length > 0 && (
                      <span className="qr-th">
                        <Thumb m={p.media[0]} size={16} />
                      </span>
                    )}
                    {/* The tab says the rest. */}
                    {(p.status !== filter || yourTurn(p)) && <StateMark p={p} />}
                    <span className="qr-go">
                      <Icon n="next" />
                    </span>
                  </button>
                  {canMove && p.status === 'scheduled' && (
                    <button
                      type="button"
                      className="ghost icon"
                      id={`sooner-${p.id}`}
                      title="Trade times with the post before"
                      aria-label={`Move up: ${postText(p)}`}
                      // Not left out on the first: focus would drop to the top of the page.
                      aria-disabled={!before(p.id)}
                      onClick={() => void sooner(p.id)}
                    >
                      <Icon n="up" />
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
          <OpenTimes date={date} times={open.data?.[date]} all={new Set(free).size} />
        </section>
      ))}
      {counts && q.data && q.data.length < counts[filter] && (
        <div className="qmore">
          <button
            type="button"
            className="btn sm"
            // Not disabled while loading: that would drop the focus.
            aria-disabled={q.isPlaceholderData}
            onClick={() => {
              if (q.isPlaceholderData) return
              focusNew()
              setShown({ key: listKey, limit: limit + PAGE })
            }}
          >
            Show more
          </button>
          <span className="muted small">
            {q.data.length} of {counts[filter]}
          </span>
        </div>
      )}
      {counts && !!q.data?.length && (
        <div className="row">
          {/* Once all of them are listed. */}
          {q.data.length >= counts[filter] && (
            <button type="button" className="ghost" onClick={() => window.print()}>
              Print or save as PDF
            </button>
          )}
          {/* Published ones are in Analytics, with their numbers. */}
          {waiting && (
            <button type="button" className="ghost" onClick={() => void download()}>
              Download as CSV
            </button>
          )}
        </div>
      )}
      {canWrite && show === 'all' && !find && (filter === 'scheduled' || filter === 'draft') && (
        <PlansOut onPick={(id) => setShow(`g:${id}`)} />
      )}
    </div>
  )
}

/** On paper: what the row leaves out, for someone who reads the plan without Wingpost. */
function WholePost({ p }: { p: Post }) {
  const { state } = useApp()
  const own = Object.entries(p.overrides).filter(([, text]) => text && text !== p.text)
  const more = [
    ...p.thread.map((text, i) => `${i + 2}. ${text}`),
    ...own.map(([id, text]) => `${names(state.channels.filter((c) => c.id === id))}: ${text}`),
    p.firstComment && `First comment: ${p.firstComment}`,
    p.likedComment && `Comment at ${plural(p.likedComment.likes, 'like')}: ${p.likedComment.text}`,
    p.wordAnswer && `Answer to “${p.wordAnswer.word}”: ${wordings(p.wordAnswer).join('\nOr: ')}`,
  ].filter(Boolean)
  if (!more.length) return null
  return <span className="print-only qr-whole">{withoutMarkdown(more.join('\n\n'))}</span>
}

/** The posts of a thread. One may have files only. */
const parted = (p: Post) => tidyThread(p.thread, p.media).thread.length + 1

function mediaLabel(m: { kind: string }[]) {
  const v = m.filter((x) => x.kind === 'video').length,
    i = m.length - v
  return [i && plural(i, 'image'), v && plural(v, 'video')].filter(Boolean).join(', ')
}

/** The free times of a day. One not free on `all` channels says which it is free on. */
function OpenTimes({ date, times, all }: { date: string; times?: OpenTime[]; all: number }) {
  const { compose, state, tz } = useApp()
  if (!times?.length) return null
  return (
    <div className="qopen">
      <span>Open times</span>
      {times.map(({ time, label, channels }) => {
        const some = channels.length < all
        const on = some ? ` on ${names(state.channels.filter((c) => channels.includes(c.id)))}` : ''
        return (
          <button
            key={`${time} ${label}`}
            type="button"
            className="qopen-chip"
            aria-label={`Write a post${label ? ` with the label ${label}` : ''} for ${dayLabel(date, tz)} at ${clock(time)}${on}`}
            onClick={() => compose({ date, time, channels, ...(label && { label }) })}
          >
            {clock(time)} {label}
            {some && <Chips ids={channels} max={4} />}
          </button>
        )
      })}
    </div>
  )
}

type Changed = { done: number; left: number; why: string[] }
const whatChanged = (done: string, r: Changed) =>
  [
    r.done && `${done} ${plural(r.done, 'post')}.`,
    r.left && `${plural(r.left, 'post')} left as before. ${r.why[0]}`,
  ]
    .filter(Boolean)
    .join(' ')

/** What can be done to all the posts found: other words in the place of those looked for, or drafts. */
function Found({ find, ids, draft }: { find: string; ids: string[]; draft: boolean }) {
  const [by, setBy] = React.useState('')
  const these = ids.length === 1 ? 'this post' : `these ${ids.length}`
  const again = `Click again to change ${plural(ids.length, 'post')}`
  const said = (done: string, r: Changed) =>
    whatChanged(done, r) || `No post has “${find}” just like that.`
  return (
    <div className="qmore qretry">
      <input
        className="input qby"
        value={by}
        onChange={(e) => setBy(e.target.value)}
        maxLength={500}
        placeholder="Replace with"
        aria-label={`Replace “${find}” with`}
      />
      <ConfirmButton
        className="btn sm"
        again={again}
        onConfirm={() =>
          void act(api.posts.replaceWords({ ids, find, by: by.trim() }), (r) => said('Changed', r))
        }
      >
        {by.trim() ? `Replace in ${these}` : `Remove it from ${these}`}
      </ConfirmButton>
      {!draft && (
        <ConfirmButton
          className="ghost"
          again={again}
          onConfirm={() => void act(api.posts.toDrafts({ ids }), (r) => said('Made drafts of', r))}
        >
          Turn {these} into {ids.length === 1 ? 'a draft' : 'drafts'}
        </ConfirmButton>
      )}
    </div>
  )
}

/**
 * A launch or an event is on another day: its posts move along, each at its own time of day. Or it
 * comes again: then they are copied, also those that are `out`.
 */
function MoveThese({ ids, out }: { ids: string[]; out: boolean }) {
  const [days, setDays] = React.useState('')
  const [back, setBack] = React.useState(false)
  // Pressed twice, they would move twice as far.
  const [busy, one] = useOneAtATime()
  const n = Math.min(Math.round(Number(days)) || 0, out ? 999 : 365)
  const these = ids.length === 1 ? 'this post' : `these ${ids.length}`
  // The same again after a lost answer is still that one copy.
  const key = React.useRef('')
  const copy = () =>
    void one(() => {
      key.current ||= newKey()
      return act(api.posts.copyDays({ ids, days: n, key: `${key.current}-${n}` }), (r) => {
        key.current = ''
        return whatChanged('Made a draft of', r)
      })
    })
  return (
    <form
      className="qmore qretry"
      onSubmit={(e) => {
        e.preventDefault()
        if (n < 1) return
        if (out) return copy()
        void one(() =>
          act(api.posts.moveDays({ ids, days: back ? -n : n }), (r) => whatChanged('Moved', r)),
        )
      }}
    >
      <input
        className="input qdays"
        type="number"
        inputMode="numeric"
        min={1}
        max={out ? 999 : 365}
        required
        value={days}
        placeholder={out ? '364' : '7'}
        onChange={(e) => setDays(e.target.value)}
        aria-label="Days"
      />
      {out ? (
        <span>{n === 1 ? 'day later' : 'days later'}</span>
      ) : (
        <select
          className="input qback"
          aria-label="Later or earlier"
          value={back ? 'earlier' : 'later'}
          onChange={(e) => setBack(e.target.value === 'earlier')}
        >
          <option value="later">{n === 1 ? 'day later' : 'days later'}</option>
          <option value="earlier">{n === 1 ? 'day earlier' : 'days earlier'}</option>
        </select>
      )}
      <button type="submit" className="btn sm" aria-disabled={busy}>
        {out ? `Copy ${these} as ${ids.length === 1 ? 'a draft' : 'drafts'}` : `Move ${these}`}
      </button>
      {!out && !back && (
        <button
          type="button"
          className="ghost"
          aria-disabled={busy}
          onClick={(e) => e.currentTarget.form?.reportValidity() && n > 0 && copy()}
        >
          Copy {these} as {ids.length === 1 ? 'a draft' : 'drafts'}
        </button>
      )}
    </form>
  )
}

/** Once a posting time is changed: the posts still at the old one can follow. */
function OldTimes({ on }: { on: State['channels'] }) {
  const { state } = useApp()
  // Every posting time each channel had since this was opened.
  const [had] = React.useState(() => new Map<string, Set<string>>())
  const old = on.flatMap((c) => {
    const now = withDefault(c.postingTimes, state.general.defaultTime)
    const all = new Set([...(had.get(c.id) ?? []), ...now])
    had.set(c.id, all)
    return [...all].filter((t) => !now.includes(t)).map((time) => ({ channel: c.id, time }))
  })
  const n = useQuery(orpc.posts.atOldTimes.queryOptions({ input: old, enabled: old.length > 0 }))
  if (!old.length || !n.data) return null
  const one = n.data === 1
  return (
    <div className="qmore">
      <ConfirmButton
        className="btn sm"
        again={`Click again to move ${plural(n.data, 'post')}`}
        onConfirm={() =>
          void act(api.posts.leaveOldTimes(old), (moved) => `Moved ${plural(moved, 'post')}.`)
        }
      >
        Move {one ? 'it' : 'them'}
      </ConfirmButton>
      <span className="muted small">
        {one ? '1 scheduled post is' : `${n.data} scheduled posts are`} still at an old posting
        time. {one ? 'It goes' : 'Each goes'} to the next free one, from its own day on.
      </span>
    </div>
  )
}

function SlotRow({
  c,
  best,
}: {
  c: State['channels'][number]
  best?: { hours: string; online: boolean }
}) {
  const { id, platform, short, postingTimes } = c
  const name = accountName(c)
  const { state, canFull, tz } = useApp()
  const addBtn = React.useRef<HTMLButtonElement>(null)
  // Quick edits show at once and are saved one after another, so a later one never undoes an
  // earlier one. The saved times show again once the last one is saved.
  const [mine, setMine] = React.useState<string[] | null>(null)
  const saving = React.useRef({ last: Promise.resolve(), left: 0 })
  const times = mine ?? postingTimes
  const hours = best && (c.timezone ? hoursThere(best.hours, c.timezone, tz) : best.hours)
  const from = hours && startOf(hours)
  // The time being changed.
  const [open, setOpen] = React.useState<string | null>(null)
  // One time added, changed or removed: a change made meanwhile on another device stays.
  const save = (change: { add?: string; remove?: string }) => {
    setMine(changeSlots(times, { add: change.add ? [change.add] : [], remove: change.remove }))
    const q = saving.current
    const before = q.last
    q.left++
    q.last = (async () => {
      await before
      await act(api.channels.setPostingTimes({ id, ...change }))
      if (--q.left) return
      await refresh()
      setMine(null)
    })()
  }
  return (
    <div className="qs-row">
      <span className="qs-ch">
        <Tile id={platform} short={short} size="sm" />
        <span className="one-line" title={name}>
          {name}
        </span>
      </span>
      <div className="qs-times">
        {c.timezone && <span className="muted small">In {placeOf(c.timezone)}:</span>}
        {times.map((t) => {
          const label = `${slotName(t)} for ${name}`
          const days = daysText(t)
          const says = (
            <>
              {clock(slotTime(t))} {days && <span className="muted">{days}</span>}{' '}
              {slotLabel(t) && <span className="lb">{slotLabel(t)}</span>}
            </>
          )
          if (open === t)
            return (
              <SlotForm
                key={t}
                start={t}
                label={`Time for ${name}`}
                onSave={(add) => add !== t && save({ remove: t, add })}
                onClose={() => {
                  setOpen(null)
                  addBtn.current?.focus()
                }}
              />
            )
          return (
            <span key={t} className="qslot">
              {canFull ? (
                <button
                  type="button"
                  className="qslot-t"
                  aria-label={`Change ${label}`}
                  onClick={() => setOpen(t)}
                >
                  {says}
                </button>
              ) : (
                says
              )}
              {canFull && (
                <button
                  type="button"
                  className="ghost icon"
                  aria-label={`Remove ${label}`}
                  onClick={() => {
                    save({ remove: t })
                    // Its button went with it.
                    addBtn.current?.focus()
                  }}
                >
                  <Icon n="x" size={12} />
                </button>
              )}
            </span>
          )
        })}
        {times.every(slotLabel) && (
          <span className="muted small">
            {times.length ? 'Other posts' : 'Default time'}: {clock(state.general.defaultTime)}
          </span>
        )}
        {canFull && (
          <AddTime
            name={name}
            first={times.some((t) => slotTime(t) === from) ? undefined : from}
            btn={addBtn}
            onAdd={(add) => save({ add })}
          />
        )}
        {hours && (
          <span className="muted small">
            {best.online ? 'Most of its followers are online' : 'Its posts did best'}{' '}
            {hoursText(hours)}
          </span>
        )}
      </div>
    </div>
  )
}

function AddTime({
  name,
  first,
  btn,
  onAdd,
}: {
  name: string
  /** The time it offers. */
  first?: string
  btn?: React.RefObject<HTMLButtonElement | null>
  onAdd: (time: string) => void
}) {
  const [adding, setAdding] = React.useState(false)
  // Focus goes back to Add time when the form closes.
  const own = React.useRef<HTMLButtonElement>(null)
  const addBtn = btn ?? own
  const wasAdding = React.useRef(false)
  React.useEffect(() => {
    if (!adding && wasAdding.current) addBtn.current?.focus()
    wasAdding.current = adding
  }, [adding])
  if (!adding)
    return (
      <button ref={addBtn} type="button" className="slot-add" onClick={() => setAdding(true)}>
        <Icon n="plus" size={14} /> Add time
      </button>
    )
  return (
    <SlotForm
      first={first}
      label={`New time for ${name}`}
      onSave={onAdd}
      onClose={() => setAdding(false)}
    />
  )
}

/** A time of day, on every day of the week or on some. */
function SlotForm({
  start,
  first: offered = '09:00',
  label,
  onSave,
  onClose,
}: {
  /** The posting time to change. */
  start?: string
  /** What a new one starts at. */
  first?: string
  label: string
  onSave: (slot: string) => void
  onClose: () => void
}) {
  const { state } = useApp()
  const [time, setTime] = React.useState(slotTime(start ?? offered))
  const [days, setDays] = React.useState(slotDays(start ?? offered))
  const [kept, setKept] = React.useState(slotLabel(start ?? ''))
  const known = React.useId()
  // In the order of the calendar's week.
  const first = Math.max(
    0,
    WEEKDAYS.findIndex((d) => state.general.weekStart.startsWith(d)),
  )
  const esc = (e: React.KeyboardEvent) => e.key === 'Escape' && onClose()
  const week = WEEKDAYS.map((_, i) => String(((first + i) % 7) + 1))
  return (
    <form
      className="slot-form"
      onSubmit={(e) => {
        e.preventDefault()
        onClose()
        onSave(slotOf(time, days, labelsIn(kept)[0]))
      }}
    >
      <input
        className="input"
        type="time"
        value={time}
        onChange={(e) => setTime(e.target.value)}
        aria-label={label}
        style={{ height: 30 }}
        onKeyDown={esc}
        autoFocus
      />
      <span className="slot-days" role="group" aria-label="Days">
        {week.map((d) => {
          const name = WEEKDAYS[+d - 1]
          const on = days.includes(d)
          return (
            <button
              key={d}
              type="button"
              className={on ? 'slot-day slot-day-on' : 'slot-day'}
              aria-pressed={on}
              onKeyDown={esc}
              onClick={() => setDays(on ? days.replace(d, '') : days + d)}
            >
              {name}
            </button>
          )
        })}
      </span>
      <input
        className="input slot-label"
        value={kept}
        onChange={(e) => setKept(e.target.value)}
        maxLength={MAX_LABEL}
        placeholder="Any post"
        aria-label="Only for posts with the label"
        list={known}
        onKeyDown={esc}
      />
      <datalist id={known}>
        {state.labels.map((l) => (
          <option key={l}>{l}</option>
        ))}
      </datalist>
      <button className="btn sm primary" type="submit" disabled={!time || !days}>
        {start ? 'Save' : 'Add'}
      </button>
      <button className="btn sm" type="button" onClick={onClose}>
        Cancel
      </button>
    </form>
  )
}

/** "9:00 AM", or "9:00 AM Sat, Sun for Tips". */
const slotName = (slot: string) =>
  [clock(slotTime(slot)), daysText(slot), slotLabel(slot) && `for ${slotLabel(slot)}`]
    .filter(Boolean)
    .join(' ')
