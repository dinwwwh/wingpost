import { useQuery } from '@tanstack/react-query'
import * as React from 'react'

import { askFor, onChannel, textFor } from '../../app/platforms/count'
import { accountName, api, orpc, thumbOf, url, whenInText } from '../lib'
import { Brand, CopyButton, Icon, Tile, toast, toastError, useMinute, Waiting } from '../ui'
import { Preview } from './Preview'
import { Unreachable } from './Unlock'

/** Just made, the link comes into view whole, with the keyboard on Copy. */
const showLink = (el: HTMLElement | null) => {
  el?.querySelector('button')?.focus({ preventScroll: true })
  el?.scrollIntoView({ block: 'nearest' })
}

/** Under the preview of a saved post: a link that shows it to someone who has no access here. */
export function SharePreview({ post }: { post: { id: string; sharedAt: Date | null } }) {
  const [now, setNow] = React.useState<{ link: string | null }>()
  // Shared before: its link shows again.
  const kept = useQuery({
    ...orpc.posts.share.queryOptions({ input: { id: post.id, on: true } }),
    enabled: !!post.sharedAt && !now,
    staleTime: Infinity,
    gcTime: 0,
  })
  const link = (now ?? kept.data)?.link
  const [busy, setBusy] = React.useState(false)
  const set = async (on: boolean) => {
    setBusy(true)
    try {
      setNow(await api.posts.share({ id: post.id, on }))
      if (!on) toast('The link does not work any more')
    } catch (e) {
      toastError(e)
    } finally {
      setBusy(false)
    }
  }
  if (!link)
    return (
      <button
        type="button"
        className="btn sm share-on"
        // The sharing just stopped: the keyboard stays here.
        autoFocus={!!now}
        disabled={busy}
        onClick={() => set(true)}
      >
        <Icon n="globe" /> Share this preview
      </button>
    )
  return (
    <div className="share-link" ref={now && showLink}>
      <input
        className="input mono"
        readOnly
        aria-label="Link to the preview"
        value={link}
        onFocus={(e) => e.currentTarget.select()}
      />
      <div className="share-acts">
        <CopyButton text={link} className="btn sm" />
        {'share' in navigator && (
          <button
            type="button"
            className="btn sm"
            onClick={() =>
              navigator.share({ url: link }).catch((e) => {
                // Closed without sending: nothing to say.
                if (e.name !== 'AbortError') toastError(e)
              })
            }
          >
            <Icon n="share" /> Send
          </button>
        )}
        <button type="button" className="ghost" disabled={busy} onClick={() => set(false)}>
          Stop sharing
        </button>
      </div>
      <p className="muted small">
        Anyone with this link sees the post as last saved, without signing in.
      </p>
    </div>
  )
}

/** The page behind such a link: how the post looks on each channel, and when it goes out. */
export function Shared({ link }: { link: string }) {
  // Its time passes while the page is open.
  useMinute()
  const q = useQuery({
    ...orpc.posts.shared.queryOptions({ input: { key: link } }),
    refetchInterval: (x) => (x.state.status === 'error' ? 5000 : false),
  })
  React.useEffect(() => {
    document.title = 'A post to look over · Wingpost'
  }, [])
  const gone = (q.error as { code?: string } | null)?.code === 'NOT_FOUND'
  if (q.isError && !gone && !q.data) return <Unreachable retry={() => q.refetch()} />
  if (q.isLoading) return <Waiting />
  const s = gone ? undefined : q.data
  return (
    <div className="shared">
      <header className="e-lhead">
        <Brand />
      </header>
      <main>
        <h1 className="serif e-h1">{s ? 'A post to look over' : 'Nothing to see here'}</h1>
        <p className="muted">
          {!s
            ? 'This link does not work any more. Ask the person who sent it for a new one.'
            : s.out
              ? `It went out ${whenInText(s.at!, s.tz)}.`
              : s.at
                ? `It ${s.draft ? 'is a draft' : `${+s.at > Date.now() ? 'is' : 'was'} planned`} for ${whenInText(s.at, s.tz)} (${s.tz.replaceAll('_', ' ')}).`
                : 'It has no time to go out yet.'}
        </p>
        <div className="shared-all">
          {s?.channels.map((c) => {
            const { post } = s
            const { words, quoted } = c
            const { thread, files } = onChannel(c.id, { ...post, thread: c.thread }, post.media)
            return (
              <section key={c.id} aria-label={c.name}>
                <h2 className="shared-ch">
                  <Tile id={c.platform} short={c.short} size="sm" title={c.name} /> {accountName(c)}
                </h2>
                <Preview
                  c={c}
                  tz={s.tz}
                  cards={false}
                  parts={textFor(c.threads, words, thread)}
                  firstComment={c.comment}
                  media={files}
                  story={post.story}
                  storyText={c.storyText && post.storyText}
                  carousel={post.carousel}
                  collaborators={c.collaborators ? post.collaborators : []}
                  tags={c.tags ? post.tags : []}
                  music={c.music ? post.music : null}
                  topic={c.topic ? post.topic : null}
                  background={c.background ? post.background : null}
                  warning={c.warning ? (post.warning ?? undefined) : undefined}
                  sensitive={c.sensitive && !!post.sensitive}
                  poll={
                    post.poll && c.poll
                      ? { ...post.poll, ...(c.poll.question && askFor(c.threads, words, thread)) }
                      : null
                  }
                  quoted={
                    quoted && {
                      text: quoted.text,
                      image: quoted.media[0] && url(thumbOf(quoted.media[0])),
                    }
                  }
                  at={s.at ?? new Date()}
                />
              </section>
            )
          })}
        </div>
      </main>
    </div>
  )
}
