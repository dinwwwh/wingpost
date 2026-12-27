import { useQuery } from '@tanstack/react-query'

import { Chips, useApp } from '../ctx'
import { fmtN, orpc, plural, type Post } from '../lib'

const count = (n: number, word: string) => (n === 1 ? plural(n, word) : `${fmtN(n)} ${word}s`)

/** The numbers of a post that is out, on each channel that has them. */
export function HowItDid({ post }: { post: Post }) {
  const { state } = useApp()
  const has =
    !post.story &&
    state.channels.some(
      (c) => c.metrics && post.targets.some((t) => t.channelId === c.id && t.remoteId),
    )
  const { data, isPending } = useQuery({
    ...orpc.analytics.post.queryOptions({ input: { id: post.id } }),
    enabled: has,
  })
  if (!has) return null
  return (
    <div className="cm-sec" role="group" aria-label="How it did">
      <div className="cm-label">
        <span>How it did</span>
      </div>
      {/* Its place is kept while a platform is slow to answer. */}
      {!data?.length && (
        <p className="muted small">{isPending ? 'Reading the numbers…' : 'No numbers yet.'}</p>
      )}
      <ul className="did">
        {state.channels.map((c) => {
          const r = data?.find((x) => x.channelId === c.id)
          if (!r) return null
          // A number stays on one line with its word.
          const said = [
            // Not every platform counts them.
            r.impressions && count(r.impressions, 'impression'),
            count(r.likes, 'like'),
            r.reposts && count(r.reposts, 'repost'),
            r.replies && (r.replies === 1 ? '1 reply' : `${fmtN(r.replies)} replies`),
            r.saves && count(r.saves, 'save'),
            r.clicks && count(r.clicks, 'click'),
          ]
          return (
            <li key={c.id}>
              <Chips ids={[c.id]} />
              <span>
                {c.name}: {said.flatMap((x) => (x ? x.replace(' ', '\u00a0') : [])).join(' · ')}
              </span>
            </li>
          )
        })}
      </ul>
    </div>
  )
}
