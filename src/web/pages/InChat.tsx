// Posts in the chat of an AI app (see app/services/in-chat.ts). The app that holds this frame is
// spoken to with messages (MCP Apps): https://modelcontextprotocol.io/seps/1865
import * as React from 'react'

import { SHOWN_AT } from '../../app/in-chat'
import { BRAND } from '../../brand'
import { accountName, url } from '../lib'
import { Icon, Tile, Waiting } from '../ui'
import { Looks, type Seen as Shown, timeOf } from './Shared'

const tell = (message: object) => parent.postMessage({ jsonrpc: '2.0', ...message }, '*')

type Seen = Shown & { /** When, in ms. */ made: number }
type Answer = {
  _meta?: { [SHOWN_AT]?: Seen }
  structuredContent?: { [SHOWN_AT]?: Seen; posts?: { id: string }[] }
  content?: { type?: string; text?: string; data?: string; mimeType?: string }[]
  isError?: boolean
}

/** The rule with our dark colours, which follows the computer until the chat says which it has. */
const darkRule = [...document.styleSheets]
  .flatMap((s) => [...s.cssRules])
  .find((r) => r instanceof CSSMediaRule && r.media.mediaText.includes('color-scheme')) as
  CSSMediaRule | undefined
const wear = (theme?: string) => {
  if (theme && darkRule) darkRule.media.mediaText = theme === 'dark' ? 'all' : 'not all'
}

const NONE = 'The post cannot be shown here.'

export function InChat() {
  const [seen, setSeen] = React.useState<Seen>()
  const [wrong, setWrong] = React.useState<string>()
  React.useEffect(() => {
    let shown: Seen | undefined
    let ids: string[] = []
    /** What an answer shows. False: nothing. */
    const show = (a: Answer) => {
      const seen = a._meta?.[SHOWN_AT] ?? a.structuredContent?.[SHOWN_AT]
      if (!seen) return false
      // A time comes as text.
      for (const p of seen.posts) p.at &&= new Date(p.at)
      ids = seen.posts.map((p) => p.id)
      files = seen.posts.flatMap((p) => [
        ...p.post.media,
        ...p.channels.flatMap((c) => c.quoted?.media ?? []),
      ])
      shown = seen
      setSeen(seen)
      setWrong(undefined)
      return true
    }
    const ask = () =>
      tell({
        id: 'again',
        method: 'tools/call',
        params: { name: 'show_posts', arguments: { ids, page: true } },
      })
    // ChatGPT may leave the answer out when its page is loaded again.
    let late: Timer
    const wait = () => {
      late = setTimeout(() => {
        if (shown) return
        if (ids.length) ask()
        else setWrong('There is no post to show yet. If this stays, ask for it again.')
      }, 4000)
    }
    /** The photos asked for through the AI app, by their id: null until they come. */
    const photos = new Map<string, string | null>()
    let files: { id: string; path: string }[] = []
    const put = (el: Element, photo: string) =>
      el instanceof HTMLVideoElement ? (el.poster = photo) : ((el as HTMLImageElement).src = photo)
    const idOf = (el: HTMLElement) => {
      const { src } = el as HTMLImageElement | HTMLVideoElement
      // The rest of the link is new each day.
      return files.find((m) => src.startsWith(url(m.path.split('?')[0])))?.id
    }
    // Many of these apps let nothing load from Wingpost itself.
    const failed = ({ target }: Event) => {
      if (!(target instanceof HTMLImageElement || target instanceof HTMLVideoElement)) return
      const id = idOf(target)
      if (!id) return
      const photo = photos.get(id)
      if (photo) put(target, photo)
      if (photos.has(id)) return
      photos.set(id, null)
      tell({
        id: `photo ${id}`,
        method: 'tools/call',
        params: { name: 'view_media', arguments: { media_id: id } },
      })
    }
    const came = (id: string, a?: Answer) => {
      const photo = a?.content?.find((x) => x.type === 'image')
      if (!photo) return
      const src = `data:${photo.mimeType};base64,${photo.data}`
      photos.set(id, src)
      for (const el of document.querySelectorAll<HTMLElement>('img, video'))
        if (idOf(el) === id) put(el, src)
    }
    const hear = ({ source, data }: MessageEvent) => {
      if (source !== parent || data?.jsonrpc !== '2.0') return
      if (data.id === 'hello' && data.result) {
        toldOf.current = !!data.result.hostCapabilities?.updateModelContext
        wear(data.result.hostContext?.theme)
        tell({ method: 'ui/notifications/initialized' })
        wait()
      } else if (data.method === 'ui/notifications/host-context-changed') {
        wear(data.params?.theme)
      } else if (data.method === 'ui/notifications/tool-input') {
        ids = data.params?.arguments?.ids ?? ids
      } else if (data.method === 'ui/notifications/tool-result') {
        const a: Answer = data.params
        if (show(a)) {
          // An old chat opened again: the links to its photos worked for a day.
          if (Date.now() - shown!.made > 20 * 3600_000) ask()
        } else if (a.isError) setWrong(a.content?.[0]?.text ?? NONE)
        else {
          // Cursor hands on only the part of an answer that the AI reads, as ChatGPT did.
          ids = a.structuredContent?.posts?.map((p) => p.id) ?? ids
          ask()
        }
      } else if (data.id === 'again') {
        const a: Answer = data.result ?? {}
        // One of several deleted since: the others stay as they were.
        if (!show(a) && !(shown && (shown.posts.length > 1 || !a.isError)))
          setWrong((a.isError && a.content?.[0]?.text) || NONE)
      } else if (String(data.id).startsWith('photo ')) came(data.id.slice(6), data.result)
      // It asks whether the page is there, or tells that it goes away.
      else if (data.method && data.id !== undefined) tell({ id: data.id, result: {} })
    }
    addEventListener('message', hear)
    addEventListener('error', failed, true)
    tell({
      id: 'hello',
      method: 'ui/initialize',
      params: {
        protocolVersion: '2026-01-26',
        appInfo: { name: BRAND.bin, version: BRAND.version },
        appCapabilities: { availableDisplayModes: ['inline'] },
      },
    })
    const page = document.getElementById('root')!
    // The frame is as tall as what it shows.
    const grown = new ResizeObserver(() =>
      tell({
        method: 'ui/notifications/size-changed',
        params: { height: Math.ceil(page.scrollHeight) },
      }),
    )
    grown.observe(page)
    return () => {
      removeEventListener('message', hear)
      removeEventListener('error', failed, true)
      grown.disconnect()
      clearTimeout(late)
    }
  }, [])
  const [on, setOn] = React.useState('')
  /** The app takes what the person looks at: "make this one shorter" is then clear to the assistant. */
  const toldOf = React.useRef(false)
  const [nth, setNth] = React.useState(0)
  const count = seen?.posts.length ?? 0
  const p = seen?.posts[nth]
  if (wrong) return <p className="e-lmain">{wrong}</p>
  if (!p) return <Waiting />
  const all = p.channels
  const cur = all.find((c) => c.id === on) ?? all[0]
  const lookAt = (to: number, id: string) => {
    setNth(to)
    setOn(id)
    const { id: post, channels } = seen.posts[to]
    const { name } = channels.find((c) => c.id === id) ?? channels[0]
    const text = `The person now looks at the post ${post}, on ${name}.`
    if (toldOf.current)
      tell({
        id: 'looks',
        method: 'ui/update-model-context',
        params: { content: [{ type: 'text', text }] },
      })
  }
  return (
    <main className="in-chat">
      {count > 1 && (
        <div className="row">
          <button
            type="button"
            className="ghost icon"
            aria-label="Previous post"
            disabled={!nth}
            onClick={() => lookAt(nth - 1, on)}
          >
            <Icon n="back" />
          </button>
          <span aria-live="polite">{`${nth + 1} of ${count}`}</span>
          <button
            type="button"
            className="ghost icon"
            aria-label="Next post"
            disabled={nth === count - 1}
            onClick={() => lookAt(nth + 1, on)}
          >
            <Icon n="next" />
          </button>
        </div>
      )}
      <p className="muted">{timeOf(p, seen.tz)}</p>
      {all.length > 1 && (
        <div className="pvtabs">
          {all.map((c) => (
            <button
              key={c.id}
              type="button"
              className={c === cur ? 'pvt pvt-on' : 'pvt'}
              aria-pressed={c === cur}
              aria-label={`Preview on ${accountName(c)}`}
              onClick={() => lookAt(nth, c.id)}
            >
              <Tile id={c.platform} short={c.short} size="sm" />
            </button>
          ))}
        </div>
      )}
      <Looks p={{ ...p, channels: [cur] }} s={seen} />
      <button
        type="button"
        className="btn"
        onClick={() =>
          tell({ id: 'open', method: 'ui/open-link', params: { url: url(`?post=${p.id}`) } })
        }
      >
        Open in {BRAND.name}
      </button>
    </main>
  )
}
