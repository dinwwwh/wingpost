import { useQuery } from '@tanstack/react-query'

import { wordings } from '../../app/auto-answer'
import { LIKES_DAYS } from '../../app/liked'
import { pageLinkOf } from '../../app/page-link'
import { useApp, useRoute } from '../ctx'
import { api, forYou, isOut, names, orpc, ownClock, plural, type Post, whenInText } from '../lib'
import { fixWord, Icon, Linked } from '../ui'
import { answering } from './AutoAnswer'
import { AddLink, ByHand } from './ByHand'
import { commentable } from './Comment'
import { HowItDid } from './HowItDid'
import { TakedownBox } from './TakedownBox'

/** Where a post stands: why it failed, where it is out, what is still to come, and what to do. */
export function PostState({
  post,
  tz,
  busy,
  run,
  retry,
  del,
  onAnswer,
  onClose,
}: {
  post: Post
  /** The composer's, so that all its times agree. */
  tz: string
  busy: boolean
  run: (does: Promise<unknown>, said: string) => Promise<void>
  retry: () => void
  /** `byHand`: the person took it down there. */
  del: (byHand?: boolean) => Promise<void>
  /** Opens Auto-answer, to change its words. */
  onAnswer: () => void
  onClose: () => void
}) {
  const { state, canWrite, canFull } = useApp()
  const { go } = useRoute()
  const it = { id: post.id }
  const leave = (to: string) => {
    onClose()
    go(to)
  }
  const chan = (id?: string) => state.channels.find((c) => c.id === id)
  /** The channel's name, else the site its link goes to: the channel was removed. */
  const where = (t: Post['targets'][number]) =>
    chan(t.channelId)?.name ?? (t.remoteUrl ? new URL(t.remoteUrl).hostname : 'A removed channel')
  /** Put there by the person, or by a flow of theirs: its link can be given, or put right. */
  const takesLink = (t: Post['targets'][number]) =>
    isOut(t) && ['reminder', 'webhook'].includes(chan(t.channelId)?.platform ?? '')
  const partOut = post.targets.some(isOut)
  const failCh = post.targets.find((t) => t.status === 'failed')
  const failC = chan(failCh?.channelId)
  /** It may be out where it failed. */
  const unsure = post.targets.some((t) => t.status === 'failed' && t.sending !== null)
  // When and where it is reposted, while that is to come.
  const repostAt =
    post.status === 'published' && post.repost && post.publishedAt
      ? new Date(+post.publishedAt + post.repost * 3600_000)
      : null
  // Where a comment still waits for its likes.
  const plan = post.likedComment
  const waits =
    plan && (!post.firstComment || post.firstComment === plan.text)
      ? commentable(post, state.channels).filter(
          (c) => c.likedComment && !plan.failed?.includes(c.id),
        )
      : []
  const looked = post.targets.some(
    (t) => t.publishedAt && +t.publishedAt + LIKES_DAYS * 86400_000 > Date.now(),
  )
  // When it is deleted: counted from the last channel it went out on.
  const lastOut = Math.max(...post.targets.map((t) => +(t.publishedAt ?? 0)))
  const removeAt =
    ['published', 'failed'].includes(post.status) && post.removeAfter && lastOut
      ? new Date(lastOut + post.removeAfter * 3600_000)
      : null
  const outOn = (id: string) =>
    post.targets.some((t) => t.channelId === id && t.status === 'published')
  /** It is on the links page, or could be. */
  const onLinks =
    post.status === 'published' &&
    !post.story &&
    !post.visibility &&
    state.channels.some((c) => c.bioLink && outOn(c.id))
  const answers = answering(post, state.channels)
  const reposts = state.channels.filter((c) => c.repost && outOn(c.id))
  /** Conversations in the Inbox about this post. */
  const { all = 0, done = 0 } =
    useQuery({
      ...orpc.inbox.threads.queryOptions({ input: { post: post.id, limit: 1 } }),
      enabled: !!post.publishedAt,
    }).data?.counts ?? {}
  const replies = all + done
  const on = (at: (t: (typeof post.targets)[number]) => boolean) =>
    names(state.channels.filter((c) => post.targets.some((t) => t.channelId === c.id && at(t))))
  const yours = forYou(post)
  const checked = on((t) => t.status === 'pending' && t.sending !== null)
  const out = on(isOut)
  /** What is out, or may be, while the rest is still to come. */
  const stays: string[] = []
  if (['draft', 'scheduled', 'failed'].includes(post.status)) {
    if (checked)
      stays.push(
        `It may be out on ${checked} already: Wingpost checks that before it sends it again.`,
      )
    // A channel it went out on may be removed since.
    if (partOut) stays.push(`What is out${out && ` on ${out}`} stays as it is.`)
  }
  const note =
    // Nowhere yet: it waits for the person.
    post.status === 'deleting' || (yours.length > 0 && yours.length === post.targets.length)
      ? null
      : post.status === 'publishing'
        ? 'This post is going out now.'
        : post.status === 'published'
          ? `This post went out ${post.publishedAt ? whenInText(post.publishedAt, tz) : 'already'}.`
          : post.status === 'scheduled' && post.failReason
            ? ownClock(post.failReason)
            : partOut
              ? 'This post is partly out already.'
              : null
  return (
    <>
      {post.status === 'failed' && (
        <div className="fail-box" role="alert">
          <h3>
            <Icon n="warn" />
            This post failed to publish
          </h3>
          <p>
            <Linked text={ownClock(post.failReason ?? failCh?.error ?? '')} />
          </p>
          <div className="fail-meta">
            <span>
              {post.attempts} {post.attempts === 1 ? 'try' : 'tries'}
            </span>
            {post.lastTryAt && <span>Last try: {whenInText(post.lastTryAt, tz)}</span>}
          </div>
          <div className="fail-acts">
            {/* The channel needs a fix in Settings first: a new login, or its keys (Full only). */}
            {canFull && (failC?.status === 'expired' || failC?.status === 'need') && (
              <button
                type="button"
                className="btn sm"
                onClick={() => leave(`settings/channels?ch=${failC.id}`)}
              >
                {fixWord(failC)} {failC.name}
              </button>
            )}
            {canWrite && (
              <button type="button" className="btn primary sm" disabled={busy} onClick={retry}>
                Retry now
              </button>
            )}
            {canWrite && (unsure || partOut || yours.length > 0) && (
              <button
                type="button"
                className="btn sm"
                disabled={busy}
                onClick={() => run(api.posts.markPublished(it), 'Marked as published')}
              >
                {unsure ? 'Mark as published' : 'Stop trying'}
              </button>
            )}
          </div>
        </div>
      )}
      {post.status === 'deleting' && (
        <TakedownBox post={post} name={where} canWrite={canWrite} busy={busy} onAct={del} />
      )}
      {yours.map((t) => (
        <ByHand
          key={t.channelId}
          post={post}
          target={t}
          name={chan(t.channelId)?.name ?? 'the other place'}
          canWrite={canWrite}
          notified={state.notified}
          inApp={!!chan(t.channelId)?.finish}
        />
      ))}
      {(note || stays.length > 0) && (
        <div className="nochs">
          {note && <Linked text={note} />}{' '}
          {post.targets.map((t) => t.status === 'published' && t.error && `${t.error} `)}
          {post.targets
            .filter((t) => t.remoteUrl)
            .map((t) => (
              <a
                key={t.channelId}
                className="link out-link"
                href={t.remoteUrl!}
                target="_blank"
                rel="noreferrer"
              >
                Open on {where(t)}
              </a>
            ))}
          {canWrite &&
            post.targets
              .filter(takesLink)
              .map((t) => (
                <AddLink
                  key={t.channelId}
                  was={t.remoteUrl}
                  name={`${t.remoteUrl ? 'Change' : 'Add'} its link on ${where(t)}`}
                  label={`Link of the post on ${where(t)}`}
                  save={(url) => api.posts.setLink({ id: post.id, channel: t.channelId, url })}
                />
              ))}
          {canWrite && onLinks && (
            <AddLink
              was={pageLinkOf(post) ?? null}
              name={
                pageLinkOf(post)
                  ? 'Change where it leads to on your links page'
                  : 'Put it on your links page'
              }
              label="Link on your links page"
              empty
              save={(url) => api.posts.setBioLink({ id: post.id, url: url || null })}
            />
          )}
          {stays.map((line) => (
            <div key={line}>{line}</div>
          ))}
          {repostAt && +repostAt > Date.now() && !!reposts.length && (
            <div>
              It will be reposted {whenInText(repostAt, tz)} on {names(reposts)}.{' '}
              {canWrite && (
                <button
                  type="button"
                  className="link"
                  disabled={busy}
                  onClick={() => run(api.posts.cancelRepost(it), 'Repost called off')}
                >
                  Do not repost
                </button>
              )}
            </div>
          )}
          {plan && !!waits.length && (
            <div>
              {looked
                ? `At ${plural(plan.likes, 'like')} it gets this comment on ${names(waits)}: “${plan.text}” `
                : `It did not get ${plural(plan.likes, 'like')} in its first ${LIKES_DAYS} days on ${names(waits)}, so its comment was not added. `}
              {canWrite && looked && (
                <button
                  type="button"
                  className="link"
                  disabled={busy}
                  onClick={() => run(api.posts.cancelLikedComment(it), 'Comment called off')}
                >
                  Do not add it
                </button>
              )}
            </div>
          )}
          {post.wordAnswer && !!answers.length && (
            <div>
              Comments that say “{post.wordAnswer.word}” on {names(answers)} get this answer: “
              {wordings(post.wordAnswer).join('” or “')}”{' '}
              {canWrite && (
                <>
                  <button type="button" className="link" disabled={busy} onClick={onAnswer}>
                    Change
                  </button>{' '}
                  <button
                    type="button"
                    className="link"
                    disabled={busy}
                    onClick={() =>
                      run(
                        api.posts.answerWord({ ...it, wordAnswer: null }),
                        'Comments are not answered',
                      )
                    }
                  >
                    Stop
                  </button>
                </>
              )}
            </div>
          )}
          {removeAt && (
            <div>
              {+removeAt > Date.now()
                ? `It will be deleted ${whenInText(removeAt, tz)}.`
                : 'It is deleted in a moment.'}{' '}
              {canWrite && (
                <button
                  type="button"
                  className="link"
                  disabled={busy}
                  onClick={() => run(api.posts.cancelRemove(it), 'The post stays')}
                >
                  Keep it
                </button>
              )}
            </div>
          )}
          {replies > 0 && (
            <button
              type="button"
              className="link out-link"
              onClick={() => leave(`inbox?about=${post.id}`)}
            >
              {replies === 1 ? 'See its conversation' : `See its ${replies} conversations`}
            </button>
          )}
        </div>
      )}
      {post.status === 'published' && <HowItDid post={post} />}
    </>
  )
}
