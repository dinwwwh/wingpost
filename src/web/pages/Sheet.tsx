import { useQuery } from '@tanstack/react-query'
import { DialogTitle } from '@ui-sdk/react/dialog'
import * as React from 'react'

import { asStory, filesFor, namedIn, ownWords } from '../../app/plan/channels'
import { IN_SHEET, PHOTO_LINK } from '../../app/plan/columns'
import { type Tab, tabsIn } from '../../app/plan/excel'
import { googleSheet, inCalendar, isSheetLink, keyFor } from '../../app/plan/links'
import type { Photos } from '../../app/plan/photos'
import { asCells, cellsOfList, readSheet } from '../../app/plan/read'
import { withPosts } from '../../app/plan/tabs'
import { monthIn } from '../../app/plan/times'
import { inTrello } from '../../app/plan/trello'
import { usualDayFirst } from '../../app/plan/when'
import { saidPosts } from '../../app/plan/written'
import { cut } from '../../app/platforms/count'
import { isNoText, wordsOf } from '../../app/words-of'
import { andList } from '../../core/words'
import { PickChannels, useApp } from '../ctx'
import { api, canPost, newKey, orpc, plural, tzLabel, whenInText } from '../lib'
import { fromPostiz, fromTrello, waitingCells, withAddresses } from '../sheet'
import {
  act,
  Icon,
  Modal,
  Seg,
  Switch,
  Tile,
  toast,
  toastError,
  useOneAtATime,
  useSettled,
} from '../ui'
import { addFile, addLink } from '../uploads'
import { readOpen, readWord } from '../word'
import { SheetScript, TrelloKey } from './PlanKeys'

/** Rows shown before they are added. */
const SHOWN = 50
const FOLLOWED: ['draft' | 'now', string][] = [
  ['draft', 'Drafts'],
  ['now', 'Posts at their times'],
]
/** Drafts the server takes in one call. */
const AT_ONCE = 500

/** Adds the rows of a spreadsheet as drafts, one post each. It may open with some `rows`. */
export function Sheet({
  rows: first = '',
  from,
  channels,
  onAdded,
  onClose,
}: {
  rows?: string
  /** Or with this file. */
  from?: File
  /** Picked already, for the rows that name none. All, if not said. */
  channels?: string[]
  /** Also when it was closed before all were there: `isOpen` is false then. */
  onAdded?: (isOpen: boolean) => void
  onClose: () => void
}) {
  const { state, tz, canFull, compose } = useApp()
  const chans = state.channels.filter((c) => c.enabled)
  const [sel, setSel] = React.useState(() =>
    chans.filter((c) => canPost(c) && (!channels || channels.includes(c.id))).map((c) => c.id),
  )
  const [raw, setRaw] = React.useState(first)
  // The tabs of a spreadsheet with posts in them, when there are several, and the one shown.
  const [tabs, setTabs] = React.useState<Tab[]>([])
  const [tab, setTab] = React.useState(0)
  // The link they came from, and whether its rows are to become posts from now on.
  const [link, setLink] = React.useState('')
  const [follow, setFollow] = React.useState(false)
  const [become, setBecome] = React.useState<'draft' | 'now'>('draft')
  const following = follow && !!link && canFull
  // The link of a spreadsheet is no post: what is in it comes instead.
  const isLink = isSheetLink(raw)
  const { posts: all, unused } = React.useMemo(
    () =>
      readSheet(
        isLink ? '' : (cellsOfList(raw, tz) ?? raw),
        tz,
        undefined,
        tabs[tab]?.name,
        !following,
      ),
    [raw, tz, isLink, tabs, tab, following],
  )
  // A sheet used every week has rows that were added before.
  const settled = useSettled(raw)
  const hasRows = all.length > 0
  const here = useQuery({
    ...orpc.posts.here.queryOptions({ input: { texts: all.map((p) => p.text) } }),
    enabled: hasRows && settled === raw,
    staleTime: 0,
  })
  const looking = hasRows && (settled !== raw || here.isLoading)
  const had = new Set(here.data)
  const isHere = (text: string) => !!text && had.has(text.normalize('NFC'))
  const fresh = all.filter((p) => !p.over && !isHere(p.text))
  const why = [
    all.some((p) => isHere(p.text)) && 'here already',
    all.some((p) => p.over) && 'marked as published or cancelled',
  ]
    .filter(Boolean)
    .join(' or ')
  const [again, setAgain] = React.useState(false)
  const old = all.length - fresh.length
  const rows = again ? all : fresh
  // A row that names its channels goes there, the others to the ones picked. One for a network that
  // is not here goes to neither: those words are not for other places.
  const own = rows.map((r) => namedIn(r.where ?? '', chans.filter(canPost), state.groups, r.ticks))
  const picked = sel.filter((id) => chans.some((c) => c.id === id))
  const posts = rows.map(({ where: _, over: _o, ticks: _t, own: words, ...p }, i) => {
    const channels = own[i].channels.length || own[i].missing.length ? own[i].channels : picked
    return {
      ...p,
      channels,
      overrides: ownWords({ text: p.text, own: words }, chans, state.groups, channels),
      story: asStory(p, chans, channels),
    }
  })
  const named = own.filter((o) => o.channels.length || o.missing.length).length
  const missing = [...new Set(own.flatMap((o) => o.missing))]
  // Sent again after a lost answer, the same rows are added once. Changed rows are new ones.
  const [key, setKey] = React.useState(newKey)
  const change = (rows: string, channels = sel) => {
    // As the field has them: else leaving it, to press a button, counts as another change.
    setRaw(rows.replace(/\r\n?/g, '\n'))
    setSel(channels)
    setKey(newKey())
    setFailed(false)
    setAgain(false)
  }
  const [busy, one] = useOneAtATime()
  const show = (all: Tab[], none: string) => {
    const { found, best } = withPosts(all, tz)
    setTabs(found)
    setTab(best)
    if (found.length) change(asCells(found[best].csv))
    else toastError(new Error(none))
  }
  // Only what was put in last counts, whatever is read first.
  const last = React.useRef(0)
  const typed = (now: string) => {
    const turn = ++last.current
    change(now)
    setTabs([])
    setLink('')
    if (isSheetLink(now) && !keyFor(now)) fetchLink(now, turn)
  }
  // The board in Trello that opens only with a key.
  const [locked, setLocked] = React.useState('')
  const keyName = locked && locked === raw ? 'Trello key' : keyFor(raw)
  // Their key of Notion, Airtable or Trello: kept only for a plan that is followed.
  const [planKey, setPlanKey] = React.useState('')
  const fetchLink = (from: string, turn: number, key?: string) =>
    void one(async () => {
      const all = await api.posts.fromSheet({ link: from, key }).catch((e) => {
        if (!key && inTrello(from) && e.code === 'FORBIDDEN') setLocked(from)
        else toastError(e)
      })
      if (!Array.isArray(all) || !file.current || turn !== last.current) return
      show(all, 'There is nothing in it.')
      setLink(from)
    })
  const file = React.useRef<HTMLInputElement>(null)
  /** The files added already, by link: not again when another one failed. */
  const got = React.useRef(new Map<string, string[]>())
  const [adding, setAdding] = React.useState('')
  // A file that cannot be had stops it, until the person says to go on without.
  const [failed, setFailed] = React.useState(false)
  const photos: Photos = Object.assign({}, ...tabs.map((t) => t.photos))
  const links = [...new Set(posts.flatMap((p) => p.files.map((f) => f.url)))]
  /** No plan, but the words of one post. */
  const asPost = (post: { text: string; files?: File[] }) => {
    onClose()
    compose({ ...post, ...(channels && { channels }) })
  }
  const open = async (f?: File) => {
    if (!f) return
    const turn = ++last.current
    setLink('')
    const [, end] = /\.(docx|xlsx|od[st])$/i.exec(f.name.toLowerCase()) ?? []
    if (end) {
      const reading =
        end === 'docx'
          ? readWord(f)
          : end === 'xlsx'
            ? tabsIn(f).then((tabs) => ({ tabs, text: '', files: [] as File[] }))
            : readOpen(f)
      const all = await reading.catch(() =>
        toastError(new Error(`Wingpost cannot read ${f.name}. Save it again, without a password.`)),
      )
      if (!all || !file.current || turn !== last.current) return
      const { found, isPlan } = withPosts(all.tabs, tz)
      // Dropped on a new post, one with any other table is the words of that post.
      if ((all.text || all.files.length) && (f === from ? !isPlan : !found.length))
        return asPost(all)
      show(all.tabs, `There are no posts in ${f.name}.`)
      return
    }
    setTabs([])
    const text = await wordsOf(f, navigator.language).catch(toastError)
    if (typeof text !== 'string' || turn !== last.current) return
    const isJson = /\.json$/i.test(f.name)
    const list = isJson ? (fromPostiz(text) ?? fromTrello(text)) : null
    const cells = list ? waitingCells(list, tz) : /\.csv$/i.test(f.name) ? asCells(text) : text
    if (isJson && !list)
      toastError(
        new Error(`${f.name} is not a list of posts from Postiz, nor a board from Trello.`),
      )
    else if (isJson && !cells) toastError(new Error(`No posts wait in ${f.name}.`))
    else if (isNoText(text))
      toastError(new Error(`Wingpost cannot read ${f.name}. Save it as “CSV UTF-8” and try again.`))
    // Dropped on a new post, the words of one: no list, and no cells.
    else if (
      f === from &&
      /\.(?:txt|md)$/i.test(f.name) &&
      !/\t/.test(text) &&
      !saidPosts(text) &&
      !cellsOfList(text, tz)
    )
      return asPost({ text: text.trim() })
    // Shown as copied cells, so a comma in it always means the next cell.
    else change(cells)
    if (cells && isJson && !text.includes('"attachments"'))
      toast('This list has no pictures. Postiz gives them from version 2.31 on.')
  }
  const openFirst = React.useEffectEvent(open)
  React.useEffect(() => void Promise.resolve(from).then((f) => openFirst(f)), [])
  // The key of the person's Buffer account while they type it: used once, and kept nowhere.
  const [bufferKey, setBufferKey] = React.useState<string | null>(null)
  /** Without a key: with the one of a channel here that posts through Buffer. */
  const fetchBuffer = (key?: string) =>
    one(async () => {
      const turn = ++last.current
      const posts = await api.posts.fromBuffer({ key }).catch(toastError)
      if (!file.current || turn !== last.current) return
      if (!Array.isArray(posts)) return setBufferKey(key ?? '')
      if (!posts.length) return toastError(new Error('No posts wait in this Buffer account.'))
      setTabs([])
      setLink('')
      change(waitingCells(posts, tz))
      setBufferKey(null)
    })
  const add = (leaveOut = false) =>
    one(async () => {
      setFailed(false)
      for (const [i, url] of links.entries()) {
        if (got.current.has(url)) continue
        setAdding(`Adding file ${i + 1} of ${links.length}…`)
        // It lies in the sheet itself.
        const photo = photos[url.replace(PHOTO_LINK, '')]
        const getting = photo
          ? addFile(new File([photo], `Photo.${photo.type.slice(6)}`, { type: photo.type }))
          : addLink(url)
        const made = await getting.catch((e) => {
          if (!leaveOut) toastError(e)
        })
        setAdding('')
        if (!file.current) return
        if (made?.length)
          got.current.set(
            url,
            made.map((m) => m.id),
          )
        else if (!leaveOut) return setFailed(true)
      }
      const lost = links.filter((url) => !got.current.has(url)).length
      const done =
        `Added ${plural(posts.length, 'draft')}` + (lost ? `, without ${plural(lost, 'file')}` : '')
      const save = posts.map(({ files, ...p }) => ({
        ...p,
        media: filesFor(files, chans, state.groups, p.channels).flatMap(({ url, ...f }) =>
          (got.current.get(url) ?? []).map((id) => ({ ...f, id })),
        ),
      }))
      const saveAll = async () => {
        for (let i = 0; i < save.length; i += AT_ONCE)
          await api.posts.saveDrafts({ posts: save.slice(i, i + AT_ONCE), key: `${key}-${i}` })
      }
      const added = await act(saveAll(), done)
      if (added) onAdded?.(!!file.current)
      // Closed meanwhile: another one may be open now.
      if (added && file.current) onClose()
    })
  const followIt = () =>
    one(async () => {
      const added = await act(
        api.followedSheets.add({
          link,
          tab: tabs[tab]?.name || undefined,
          key: keyFor(link) || locked === link ? planKey : undefined,
          channels: picked,
          become,
          dayFirst: usualDayFirst(),
        }),
        'Followed. Its posts will be here in a moment.',
      )
      if (added && file.current) onClose()
    })
  return (
    <Modal onClose={onClose} className="cm-dialog gd">
      <div className="gd-head">
        <div className="grow">
          <DialogTitle>{first ? 'Make a draft of each' : 'Bring in a plan'}</DialogTitle>
        </div>
        <button type="button" className="ghost icon" aria-label="Close" onClick={onClose}>
          <Icon n="x" />
        </button>
      </div>
      <div
        className="gd-body"
        onDragOver={(e) => e.dataTransfer.types.includes('Files') && e.preventDefault()}
        onDrop={(e) => {
          const [f] = e.dataTransfer.files
          // Words dropped in the rows are for the browser to put there.
          if (!f) return
          e.preventDefault()
          if (!busy) void open(f)
        }}
      >
        <label className="field">
          <span className="cm-label">Your plan</span>
          <textarea
            className="input sheet-in"
            rows={6}
            value={raw}
            placeholder={'Our winter menu is here\t2026-12-31 09:00'}
            readOnly={busy && isLink}
            onChange={(e) => typed(e.target.value)}
            onPaste={(e) => {
              const cells = e.clipboardData.getData('text/plain')
              const whole = withAddresses(cells, e.clipboardData.getData('text/html'))
              if (whole === cells) return
              e.preventDefault()
              // As if typed, so the browser's own undo takes it back.
              document.execCommand('insertText', false, whole)
            }}
          />
          {!first && (
            <span className="muted small">
              Paste the link of your plan in Google Sheets, Google Docs, Notion, Airtable, Trello or
              a calendar, or of a file on a server. Or paste its rows, one post in each, or posts
              that ChatGPT wrote. Columns named Date, Channel, Image, Labels and Time zone are used
              too. Without a time zone, times are in {tzLabel(tz)}.
            </span>
          )}
        </label>
        <input
          ref={file}
          type="file"
          accept=".csv,.xlsx,.ods,.docx,.odt,.tsv,.txt,.json,application/vnd.oasis.opendocument.spreadsheet,application/vnd.oasis.opendocument.text,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          hidden
          onChange={(e) => {
            void open(e.target.files?.[0])
            // The same file can be picked again, once corrected.
            e.target.value = ''
          }}
        />
        {!first && (
          <div className="row gd-link">
            <button type="button" className="btn sm" onClick={() => file.current?.click()}>
              <Icon n="upload" /> Open an Excel, Word, LibreOffice or CSV file
            </button>
            {bufferKey === null && (
              <button
                type="button"
                className="ghost"
                disabled={busy}
                onClick={() =>
                  chans.some((c) => c.platform.startsWith('buffer-'))
                    ? void fetchBuffer()
                    : setBufferKey('')
                }
              >
                Bring in what waits in Buffer
              </button>
            )}
          </div>
        )}
        {bufferKey !== null && (
          <form
            className="field"
            onSubmit={(e) => {
              e.preventDefault()
              void fetchBuffer(bufferKey)
            }}
          >
            <label className="cm-label" htmlFor="buffer-key">
              Your Buffer API key
            </label>
            <div className="row">
              <input
                id="buffer-key"
                className="input grow"
                type="password"
                autoComplete="off"
                autoFocus
                required
                value={bufferKey}
                onChange={(e) => setBufferKey(e.target.value)}
              />
              <button type="submit" className="btn" disabled={busy}>
                Get the posts
              </button>
            </div>
            <span className="muted small">
              Make one in Buffer under{' '}
              <a href="https://publish.buffer.com/settings/api" target="_blank" rel="noreferrer">
                Settings › API
              </a>
              . Wingpost uses it now and does not keep it.
            </span>
          </form>
        )}
        {googleSheet(raw) && !busy && <SheetScript isPrivate />}
        {keyName === 'Trello key' && (
          <TrelloKey
            busy={busy}
            onKey={(key) => {
              setPlanKey(key)
              fetchLink(raw, last.current, key)
            }}
          />
        )}
        {keyFor(raw) && (
          <form
            className="field"
            onSubmit={(e) => {
              e.preventDefault()
              fetchLink(raw, last.current, planKey)
            }}
          >
            <label className="cm-label" htmlFor="plan-key">
              Your {keyFor(raw)}
            </label>
            <div className="row">
              <input
                id="plan-key"
                className="input grow"
                type="password"
                autoComplete="off"
                autoFocus
                required
                value={planKey}
                onChange={(e) => setPlanKey(e.target.value)}
              />
              <button type="submit" className="btn" disabled={busy}>
                Get the posts
              </button>
            </div>
            <span className="muted small">
              {keyFor(raw) === 'Notion key' ? (
                <>
                  Make one in Notion under{' '}
                  <a
                    href="https://app.notion.com/developers/connections"
                    target="_blank"
                    rel="noreferrer"
                  >
                    Internal connections
                  </a>
                  . Create a connection, pick the page with your plan under Content access, and copy
                  the token under Configuration. It only has to read; if it may also update,
                </>
              ) : (
                <>
                  Make one in Airtable under{' '}
                  <a href="https://airtable.com/create/tokens" target="_blank" rel="noreferrer">
                    Personal access tokens
                  </a>
                  . Add the scopes data.records:read and schema.bases:read, and the base with your
                  plan. With data.records:write too,
                </>
              )}{' '}
              Wingpost marks a row as published once its post is out. Wingpost keeps it only if you
              follow this plan.
            </span>
          </form>
        )}
        {tabs.length > 1 && (
          <label className="field">
            <span className="cm-label">Tab</span>
            <select
              className="input"
              aria-label="Tab"
              value={tab}
              onChange={(e) => {
                setTab(+e.target.value)
                change(asCells(tabs[+e.target.value].csv))
              }}
            >
              {tabs.map((t, i) => (
                <option key={i} value={i}>
                  {t.name}
                </option>
              ))}
            </select>
          </label>
        )}
        {(!named || named < own.length) && (
          <>
            <div className="cm-label">{named ? 'Post the others to' : 'Post to'}</div>
            <PickChannels from={chans} sel={sel} onChange={(ids) => change(raw, ids)} />
          </>
        )}
        {missing.length > 0 && (
          <p className="muted small">
            No channel here for {andList(missing)}. Connect one first, or posts for nowhere else
            become drafts without a channel.
          </p>
        )}
        {all.length > 0 && unused.length > 0 && (
          <p className="muted small">Not used: {andList(unused.map((name) => cut(name, 40)))}.</p>
        )}
        {old > 0 && !following && (
          <p className="muted small">
            {plural(old, 'post')}
            {again && ' of these'} {old === 1 ? 'is' : 'are'} {why}
            {again ? '.' : ', and left out.'}{' '}
            <button
              type="button"
              className="ghost"
              onClick={() => {
                setAgain(!again)
                setKey(newKey())
              }}
            >
              {again ? 'Leave out' : 'Add too'}
            </button>
          </p>
        )}
        {posts.length > 0 && (
          <ol className="sheet-rows" aria-label="Posts found">
            {posts.slice(0, SHOWN).map((p, i) => (
              <li key={i}>
                <span className="muted small">
                  {p.scheduledAt
                    ? whenInText(p.scheduledAt, tz)
                    : p.unread
                      ? `No time: “${cut(p.unread, 20)}”?`
                      : 'No time'}
                  {p.scheduledAt && +p.scheduledAt < Date.now() && (
                    <span className="sheet-past">In the past</span>
                  )}
                </span>
                <span className="sheet-text grow">{p.text}</span>
                {Object.keys(p.overrides).length > 0 && (
                  <span className="muted small">
                    other words on{' '}
                    {andList([...new Set(chans.flatMap((c) => (p.overrides[c.id] ? c.name : [])))])}
                  </span>
                )}
                {p.story && <span className="muted small">story</span>}
                {p.thread.length > 0 && (
                  <span className="muted small">thread of {p.thread.length + 1}</span>
                )}
                {p.left && <span className="muted small">still has “{cut(p.left, 20)}”</span>}
                {p.noFile && (
                  <span className="muted small">
                    {p.noFile === IN_SHEET
                      ? 'its picture is only in the sheet'
                      : `no file: “${cut(p.noFile, 20)}”`}
                  </span>
                )}
                {p.files.length > 0 && (
                  <span className="muted small">{plural(p.files.length, 'file')}</span>
                )}
                {named > 0 && (
                  <span className="sheet-to">
                    {!p.channels.length && <span className="muted small">No channel</span>}
                    {chans
                      .filter((c) => p.channels.includes(c.id))
                      .map((c) => (
                        <Tile key={c.id} id={c.platform} short={c.short} size="xs" title={c.name} />
                      ))}
                  </span>
                )}
              </li>
            ))}
            {posts.length > SHOWN && (
              <li className="muted small">and {plural(posts.length - SHOWN, 'more post')}</li>
            )}
          </ol>
        )}
        {link && canFull && all.length > 0 && (
          <div className="field">
            <div className="row">
              <span className="grow">Follow this plan</span>
              <Switch on={follow} label="Follow this plan" onChange={setFollow} />
            </div>
            {follow && (
              <div>
                <Seg
                  label="Its rows become"
                  value={become}
                  onChange={setBecome}
                  options={FOLLOWED}
                />
              </div>
            )}
            <span className="muted small">
              {follow && inCalendar(link)
                ? become === 'draft'
                  ? 'Looks every 10 minutes. A new event becomes a draft; change or delete an event, and its draft follows until you schedule it.'
                  : 'Looks every 10 minutes. An event with words in its description goes out when it begins; one with only a title, or marked as tentative, becomes a draft. Change or delete an event, and its post follows until it is out. Whoever may edit the calendar can post through it.'
                : !follow
                  ? 'For a plan you or others keep there: what is new or changed in it comes here by itself.'
                  : become === 'draft'
                    ? 'Looks every 10 minutes. A new row becomes a draft; change or delete a row, and its draft follows until you schedule it.'
                    : 'Looks every 10 minutes. A row with a time goes out then; where it has a Status column (on a board in Trello: its list), only once that says Approved, Ready or Scheduled, and a row without a time then takes the next free posting time. Until then it is a draft. Change or delete a row, and its post follows until it is out. Whoever may edit the plan can post through it.'}
              {follow && tabs[tab] && monthIn(tabs[tab].name) && ' Tabs of later months count too.'}
            </span>
            {follow && googleSheet(link) && <SheetScript />}
          </div>
        )}
      </div>
      <div className="gd-foot">
        <button
          type="button"
          className="btn primary"
          disabled={busy || (!following && (!posts.length || looking))}
          onClick={() => void (following ? followIt() : add())}
        >
          {following
            ? 'Follow'
            : adding || (posts.length ? `Add ${plural(posts.length, 'draft')}` : 'Add drafts')}
        </button>
        {failed ? (
          <button type="button" className="btn" disabled={busy} onClick={() => void add(true)}>
            Leave out files that fail
          </button>
        ) : (
          <span className="muted small">
            {following
              ? 'You can stop it under Settings › Planning.'
              : 'You look them over before they are scheduled.'}
          </span>
        )}
      </div>
    </Modal>
  )
}
