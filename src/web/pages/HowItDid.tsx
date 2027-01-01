import { useQuery } from '@tanstack/react-query'

import { pageOn } from '../../app/quotes'
import { Chips, useApp } from '../ctx'
import { fmtN, orpc, plural, type Post } from '../lib'

const count = (n: number, word: string) => (n === 1 ? plural(n, word) : `${fmtN(n)} ${word}s`)
/** "6.2 s", or "1:05 min" for a long one. */
const seconds = (s: number) =>
  s < 60
    ? `${Math.round(s * 10) / 10} s`
    : `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')} min`

/** The numbers of a post that is out, on each channel that has them. */
export function HowItDid({ post }: { post: Post }) {
  const { state } = useApp()
  const { story, media } = post
  const has = state.channels.some(
    (c) =>
      (story ? c.storyMetrics : c.metrics) &&
      post.targets.some((t) => t.channelId === c.id && t.remoteId),
  )
  const { data, isPending } = useQuery({
    ...orpc.analytics.post.queryOptions({ input: { id: post.id } }),
    enabled: has || state.general.countClicks,
  })
  if (!has && !data?.length) return null
  const length = media.length === 1 ? media[0].seconds : null
  return (
    <div className="cm-sec" role="group" aria-label="How it did">
      <div className="cm-label">
        <span>How it did</span>
      </div>
      {/* Its place is kept while a platform is slow to answer. */}
      {!data?.length && (
        <p className="muted small">
          {isPending
            ? 'Reading the numbers…'
            : story
              ? 'No numbers. Instagram tells them for a day only.'
              : 'No numbers yet.'}
        </p>
      )}
      <ul className="did">
        {state.channels.map((c) => {
          const r = data?.find((x) => x.channelId === c.id)
          if (!r) return null
          // An article may have comments, and on a website of your own nobody can like it.
          const article = pageOn(c.look) === 'article'
          // A number stays on one line with its word.
          const counted = 'likes' in r && [
            // Not every platform counts them.
            r.impressions && count(r.impressions, 'impression'),
            // Nor a story's likes, nor views under 5.
            story
              ? !r.impressions && 'fewer than 5 views'
              : (!article || r.likes) && count(r.likes, 'like'),
            r.reposts && count(r.reposts, 'repost'),
            ((article && c.comments) || r.replies) &&
              (r.replies === 1 ? '1 reply' : `${fmtN(r.replies)} replies`),
            r.saves && count(r.saves, 'save'),
            r.clicks && count(r.clicks, 'click'),
            // A video.
            r.watchedSeconds &&
              `watched for ${seconds(r.watchedSeconds)}${length && r.watchedSeconds <= length ? ` (${Math.round((r.watchedSeconds / length) * 100)}%)` : ''} on average`,
            r.halfLeftAtPercent != null &&
              `half had left ${length ? `by ${seconds((r.halfLeftAtPercent / 100) * length)}` : `after ${r.halfLeftAtPercent}% of it`}`,
            r.sawEndPercent != null && `${r.sawEndPercent}% saw the end`,
            r.skippedPercent != null && `${Math.round(r.skippedPercent)}% skipped it within 3 s`,
          ]
          const said = [
            ...(counted || []),
            r.linkClicks && count(r.linkClicks, 'link click'),
          ].flatMap((x) => (x ? x.replaceAll(' ', '\u00a0') : []))
          return (
            <li key={c.id}>
              <Chips ids={[c.id]} />
              <span>
                {c.name}: {said.join(' · ') || 'No numbers yet'}
              </span>
            </li>
          )
        })}
      </ul>
    </div>
  )
}
