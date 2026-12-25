import type { Post } from '../lib'
import { Icon, Linked } from '../ui'

/** How taking a post down goes on each channel, said for people. */
const TAKEDOWN: Record<string, string> = {
  pending: 'Taking down…',
  done: 'Taken down',
  hand: 'Taken down by you',
  failed: 'Failed',
  manual: 'Take down by hand',
}

/** A post being deleted: where it is down, and where it still is, with what to do there. */
export function TakedownBox({
  post,
  name,
  canWrite,
  busy,
  onAct,
}: {
  post: Post
  name: (channelId: string) => string
  canWrite: boolean
  busy: boolean
  onAct: (byHand?: boolean) => Promise<void>
}) {
  const ts = post.targets.filter((t) => t.takedown)
  const failed = ts.some((t) => t.takedown === 'failed')
  const stuck = failed || ts.some((t) => t.takedown === 'manual')
  const going = ts.some((t) => t.takedown === 'pending')
  return (
    <div className={stuck && !going ? 'fail-box' : 'nochs takedown'} role="status">
      <h3>
        {stuck && !going && <Icon n="warn" />}
        {going ? 'Taking this post down' : 'This post is still up on some channels'}
      </h3>
      <ul className="takedown-list">
        {ts.map((t) => (
          <li key={t.channelId}>
            <strong>{name(t.channelId)}</strong>: {TAKEDOWN[t.takedown!]}
            {t.error && (
              <Linked text={`. ${t.takedown === 'pending' ? 'Trying again: ' : ''}${t.error}`} />
            )}
            {(t.takedown === 'failed' || t.takedown === 'manual') && t.remoteUrl && (
              <>
                {' '}
                <a className="link out-link" href={t.remoteUrl} target="_blank" rel="noreferrer">
                  Open on {name(t.channelId)}
                </a>
              </>
            )}
          </li>
        ))}
      </ul>
      {canWrite && stuck && !going && (
        <div className="fail-acts">
          {failed && (
            <button
              type="button"
              className="btn primary sm"
              disabled={busy}
              onClick={() => void onAct()}
            >
              Try again
            </button>
          )}
          <button type="button" className="btn sm" disabled={busy} onClick={() => void onAct(true)}>
            I deleted it there
          </button>
        </div>
      )}
    </div>
  )
}
