import { useQuery } from '@tanstack/react-query'
import { DialogTitle } from '@ui-sdk/react/dialog'
import * as React from 'react'

import { type Feature, FEATURES } from '../../app/platforms/types'
import { pageOn } from '../../app/quotes'
import { BRAND } from '../../brand'
import { andList, hasWords } from '../../core/words'
import { tooMany, useApp, useRoute } from '../ctx'
import {
  api,
  betterUrl,
  type Channel,
  inView,
  isPhone,
  orpc,
  plural,
  showDetail,
  tzLabel,
  whenInText,
} from '../lib'
import {
  act,
  BackToList,
  ConfirmButton,
  CopyButton,
  endsIn,
  Find,
  Icon,
  Modal,
  StatusChip,
  Switch,
  Tile,
  toast,
  toastError,
  useInPlaceOfList,
  useOneAtATime,
} from '../ui'
import { KeyPage } from './KeyPage'
import { PasteBack } from './PasteBack'
import { SignInLink } from './SignInFor'
import { ZoneOptions } from './ZoneOptions'

/** The channel list + detail used by Setup and Settings › Channels. */
export function ChannelsPanel() {
  const { canFull, state } = useApp()
  const q = useQuery(orpc.channels.list.queryOptions())
  const params = new URLSearchParams(location.search)
  const [sel, setSel] = React.useState(params.get('ch'))
  const [adding, setAdding] = React.useState(false)
  // Before a phone's step for the account in the link: Back leads to the list.
  React.useLayoutEffect(() => {
    if (params.get('connected'))
      toast(`${state.channels.find((c) => c.id === params.get('ch'))?.name ?? 'Channel'} connected`)
    if (params.get('error')) toastError(params.get('error'))
    // Said once: a reload must not show it again.
    if (location.search) history.replaceState(null, '', location.pathname)
  }, [])
  // Another device added, removed or changed an account: the list looks again.
  const seen = JSON.stringify(state.channels)
  const seenAt = React.useRef(seen)
  React.useEffect(() => {
    if (seenAt.current === seen) return
    seenAt.current = seen
    void q.refetch()
  }, [seen])
  const [words, setWords] = React.useState('')
  const list = q.data ?? []
  // On a phone an account takes the place of the list, so none is open until one is tapped.
  const cur = list.find((c) => c.id === sel) ?? (isPhone() ? undefined : list[0])
  const page = React.useRef<HTMLDivElement>(null)
  const close = () => setSel(null)
  useInPlaceOfList(page, !!cur, close)
  // An account picked in the list, just added or named in the link comes into view, once it is
  // shown (a new one shows when the list has loaded again).
  const reveal = React.useRef(params.get('ch'))
  const fresh = React.useRef('')
  const detail = React.useRef<HTMLDivElement>(null)
  React.useEffect(() => {
    if (!reveal.current || cur?.id !== reveal.current) return
    reveal.current = null
    showDetail(detail.current)
    // The account just added is to be set up next.
    if (fresh.current === cur.id) detail.current?.focus({ preventScroll: true })
    fresh.current = ''
  }, [cur?.id])
  const toggle = async (c: Channel, on: boolean) => {
    const warn = (r: { scheduled: number }) =>
      r.scheduled
        ? `${plural(r.scheduled, 'scheduled post')} on ${c.name} will fail if they come due while it is off`
        : undefined
    // The open account stays open: keys being typed there are kept.
    await act(api.channels.setEnabled({ id: c.id, enabled: on }), warn)
  }
  const added = (id: string) => {
    setAdding(false)
    reveal.current = fresh.current = id
    setSel(id)
  }
  // The account's name where the title already has its handle: "X (@handle)".
  const subtitle = ({ name, account: a, byHand, look, platformName }: Channel) =>
    byHand && a
      ? 'You post there'
      : a && look === 'webhook'
        ? platformName
        : ((a?.handle && !name.includes(a.handle) ? a.handle : a?.name || a?.handle) ??
          'Not connected')
  const shown = list.filter((c) => hasWords(`${c.name} ${subtitle(c)}`, words.trim()))
  if (!q.data) return null
  if (!list.length)
    return (
      <div className="chan">
        <div className="chan-detail">
          <AddAccount onAdded={added} first />
        </div>
      </div>
    )
  return (
    <div className="chan" ref={page}>
      <div className="chan-list">
        {(tooMany(list) || !!words) && (
          <Find value={words} onChange={setWords} what="accounts" hint="Find an account" />
        )}
        {shown.map((c) => (
          <div key={c.id} className={c.id === cur?.id ? 'prow prow-on' : 'prow'}>
            <button
              type="button"
              className="prow-main"
              aria-pressed={c.id === cur?.id}
              onClick={() => {
                if (c.id === cur?.id) return showDetail(detail.current)
                reveal.current = c.id
                setSel(c.id)
              }}
            >
              <Tile id={c.platform} short={c.short} size="sm" />
              <span className="prow-name">
                {c.name}
                <span className="prow-sub">{subtitle(c)}</span>
              </span>
              <StatusChip c={c} />
            </button>
            <Switch
              on={c.enabled}
              onChange={(v) => toggle(c, v)}
              label={`Use ${c.name}`}
              disabled={!canFull}
            />
          </div>
        ))}
        {!shown.length && <p className="muted small">No account has these words.</p>}
        {canFull && (
          <button type="button" className="ghost chan-add" onClick={() => setAdding(true)}>
            <Icon n="plus" /> Add account
          </button>
        )}
      </div>
      {cur && (
        <Detail
          key={cur.id}
          c={cur}
          onClose={close}
          onToggle={(v) => toggle(cur, v)}
          box={detail}
        />
      )}
      {adding && (
        <Modal onClose={() => setAdding(false)} className="cm-dialog gd">
          <div className="gd-head">
            <div className="grow">
              <DialogTitle>Add an account</DialogTitle>
            </div>
            <button
              type="button"
              className="ghost icon"
              aria-label="Close"
              onClick={() => setAdding(false)}
            >
              <Icon n="x" />
            </button>
          </div>
          <div className="gd-body">
            <AddAccount onAdded={added} />
          </div>
        </Modal>
      )}
    </div>
  )
}

/** What else people call a platform, where its own words do not say it. */
const ALSO: Record<string, string> = {
  'X': 'Twitter',
  'Matrix': 'Element',
  'WordPress': 'blog',
  'WordPress.com': 'blog',
  'Ghost': 'blog newsletter',
  'Blogger': 'blogspot google',
  'Micropub': 'blog indieweb pagecord indiekit',
  'dev.to': 'blog',
  'listmonk': 'newsletter',
}
/** Without "via Buffer", which its heading says already. */
const bare = (name: string) => name.replace(/ via \w+$/, '')

/**
 * Pick a platform, and on X or Facebook the app: one already set up (its accounts share the
 * keys) or a new one with its own keys. Every network through Buffer or Zernio shares one API key the same way.
 */
function AddAccount({ onAdded, first }: { onAdded: (id: string) => void; first?: boolean }) {
  const { canFull } = useApp()
  const q = useQuery(orpc.channels.platforms.queryOptions())
  const [pick, setPick] = React.useState<string | null>(null)
  const [app, setApp] = React.useState('')
  const [words, setWords] = React.useState('')
  const p = q.data?.find((x) => x.id === pick)
  const [, one] = useOneAtATime()
  const add = (platform: string, app: string | null) =>
    one(() => act(api.channels.add({ platform, app }), (ch) => onAdded(ch.id)))
  const all = q.data ?? []
  // By the start of a word: "x" is X, not everything with "text".
  const asked = words.toLowerCase().split(/\s+/)
  const match = all.filter((x) => {
    const own = `${x.name} ${x.about} ${ALSO[bare(x.name)] ?? ''}`.toLowerCase().split(' ')
    return asked.every((w) => own.some((o) => o.startsWith(w)))
  })
  // A place that is not here can still be reached by the ones for anywhere else.
  const found = match.length ? match : all.filter((x) => x.named)
  const quick = found.filter((x) => !x.ownApp && !x.appOf && !x.named)
  const isPage = (x: { id: string }) => pageOn(x.id) === 'article'
  // A heading comes with its platforms, not before they have loaded.
  const ways = (
    [
      ['Quick to connect', quick.filter((x) => !isPage(x))],
      [
        'Through Buffer, with its API key: free for 3 channels, but no inbox',
        found.filter((x) => x.appOf === 'Buffer'),
      ],
      ['With a developer app of your own (each has a guide)', found.filter((x) => x.ownApp)],
      [
        'Through Zernio, with its API key: a paid service, 2 accounts free',
        found.filter((x) => x.appOf === 'Zernio'),
      ],
      ['Articles and email', quick.filter(isPage)],
      ['Anywhere else', found.filter((x) => x.named)],
    ] as const
  ).filter(([, list]) => list.length)
  const choose = (x: NonNullable<typeof q.data>[number]) => {
    if (!x.apps?.length) return void add(x.id, null)
    setPick(x.id)
    setApp(x.apps[0].id)
  }
  return (
    <div className="add-acc">
      {first && (
        <h3 className="cd-title">{canFull ? 'Add your first account' : 'No accounts yet'}</h3>
      )}
      <p className="muted small">
        {canFull
          ? 'Pick a platform. You can add several accounts on each.'
          : 'Only a Full session can add accounts.'}
      </p>
      {canFull && all.length > 0 && (
        <Find
          value={words}
          onChange={(v) => {
            setWords(v)
            setPick(null)
          }}
          what="platforms"
          hint="Find a platform"
        />
      )}
      {all.length > 0 && !match.length && (
        <p className="small" role="status">
          Nothing here is called “{words.trim()}”. These reach any other place:
        </p>
      )}
      {ways.map(([how, list]) => (
        <div key={how} className="add-way">
          <p className="flabel">{how}</p>
          <div className="add-plats">
            {list.map((x) => (
              <button
                key={x.id}
                type="button"
                className={x.id === pick ? 'prow-main prow-on' : 'prow-main'}
                aria-pressed={x.id === pick}
                aria-label={x.name}
                disabled={!canFull}
                onClick={() => choose(x)}
              >
                <Tile id={x.id} short={x.short} size="sm" />
                <span className="prow-name">{bare(x.name)}</span>
              </button>
            ))}
          </div>
        </div>
      ))}
      {p?.apps?.length ? (
        <div className="add-app" key={p.id} ref={inView}>
          <label className="field">
            <span className="flabel">{p.appOf ? `${p.appOf} account` : 'App'}</span>
            <select className="input" value={app} onChange={(e) => setApp(e.target.value)}>
              {p.apps.map((a) => (
                <option key={a.id} value={a.id}>
                  Same {p.appOf ? `${p.appOf} account` : 'app'} as {a.accounts.join(', ')}
                </option>
              ))}
              <option value="">
                {p.appOf
                  ? `Another ${p.appOf} account, with its own key`
                  : 'A new app, with its own keys'}
              </option>
            </select>
          </label>
          <p className="muted small">
            {p.appOf
              ? `Channels on one ${p.appOf} account share its API key, so you paste it once.`
              : 'Accounts on one app share its keys, so you paste them once. A new app suits another developer account or project.'}
          </p>
          <div>
            <button type="button" className="btn primary" onClick={() => add(p.id, app || null)}>
              Add {p.name} account
            </button>
          </div>
        </div>
      ) : null}
    </div>
  )
}

/** The form's values as saved: secrets start empty (they are never sent back). */
const kept = (c: Channel) =>
  Object.fromEntries(c.fields.map((f) => [f.key, f.secret ? '' : (f.value ?? '')]))
function Detail({
  c,
  onClose,
  onToggle,
  box,
}: {
  c: Channel
  onClose: () => void
  onToggle: (v: boolean) => Promise<unknown>
  box: React.Ref<HTMLDivElement>
}) {
  const { canFull, canWrite, state, tz } = useApp()
  const { go } = useRoute()
  const title = React.useRef<HTMLHeadingElement>(null)
  // The fields as opened or last saved here: only what was changed since is sent, so a change
  // made on another device meanwhile stays.
  const [base, setBase] = React.useState(() => kept(c))
  const [vals, setVals] = React.useState(base)
  const [busy, setBusy] = React.useState(false)
  // The page to sign in on, where the person pastes back what it answers.
  const [signIn, setSignIn] = React.useState('')
  // Opened once all of its setup is done: the steps are folded. They stay as they are while the
  // person is at them.
  const fine = c.status === 'ok' && !c.permissions.some((p) => p.granted === false)
  const [settled] = React.useState(fine)
  const features = Object.keys(c.features) as Feature[]
  const [unfolded, setUnfolded] = React.useState(false)
  // What the last test found, as the server keeps it.
  const note =
    c.status === 'ok' && c.account
      ? {
          ok: true,
          text: c.byHand
            ? `${BRAND.name} reminds you, and you post it`
            : c.look === 'webhook'
              ? 'Each post goes to your flow'
              : `Connected as ${c.account.name}${c.account.handle ? ` (${c.account.handle})` : ''}`,
        }
      : c.lastError
        ? { ok: false, text: c.lastError }
        : null
  // Changing most plain fields clears saved secrets on the server (of the app, or of the account),
  // so they must be pasted again.
  const reenter = (app: boolean) =>
    c.fields.some((f) => f.app === app && !f.secret && !f.loose && vals[f.key] !== base[f.key])
  const saved = (f: Channel['fields'][number]) => f.set && !(f.secret && reenter(f.app))
  const filled = (f: Channel['fields'][number]) => saved(f) || !!vals[f.key]?.trim()
  const missing = c.fields.some((f) => !f.optional && !filled(f))
  const changed = c.fields.filter((f) => vals[f.key] !== base[f.key])
  const dirty = changed.length > 0
  const own = c.fields.filter((f) => !f.app)
  // A sign-in is for the server it was made on (Mastodon): another one asks again.
  const needsOAuth = c.oauth && (!c.connected || own.some((f) => changed.includes(f)))
  // Nothing to make by hand first: the fields and Connect are all there is.
  const direct = !c.guide.length
  const appFields = c.fields.filter((f) => f.app)
  // Where the keys are made, without going through the guide.
  const link = c.guide.find((g) => g.link)?.link

  async function save() {
    if (dirty) {
      // The fields as saved (trimmed, say), so nothing looks changed afterwards.
      const keys = Object.fromEntries(changed.map((f) => [f.key, vals[f.key]]))
      const now = kept(await api.channels.saveKeys({ id: c.id, keys }))
      setBase(now)
      setVals(now)
    }
  }
  async function run() {
    if (busy) return
    setBusy(true)
    await act(saveAndTest())
    setBusy(false)
  }
  async function saveAndTest() {
    await save()
    if (needsOAuth) await goConnect()
    else await api.channels.test({ id: c.id })
  }
  /** Off to the platform to approve; it sends the person back to Settings › Channels. */
  async function goConnect() {
    const { url } = await api.channels.connect({ id: c.id })
    if (c.pastesBack) setSignIn(url)
    else location.assign(url)
  }
  const reconnect = () => goConnect().catch(toastError)
  const ends = endsIn(c)
  const disconnect = () =>
    act(api.channels.disconnect({ id: c.id }), (r) =>
      r.scheduled
        ? `${c.name} disconnected. ${plural(r.scheduled, 'scheduled post')} there will fail unless you connect it again before they are due`
        : `${c.name} disconnected`,
    )

  const label = busy
    ? 'Testing…'
    : needsOAuth
      ? `${direct ? 'Connect' : 'Save and connect'} ${c.platformName}`
      : c.byHand
        ? 'Save'
        : dirty
          ? 'Save and test'
          : 'Test connection'
  const fields = (
    <div className="fields">
      {[...appFields, ...own].map((f) => (
        <label key={f.key} className="field">
          <span className="flabel">{f.label}</span>
          <input
            // Not a password field: the browser would offer to save the key, and later put the
            // old one back in here.
            className={f.secret ? 'input mono dots' : 'input mono'}
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            disabled={!canFull}
            value={vals[f.key] ?? ''}
            placeholder={
              f.secret && saved(f)
                ? f.once
                  ? 'To sign in again'
                  : 'Saved. Paste to replace'
                : f.secret && f.set
                  ? 'Paste it again'
                  : f.placeholder
            }
            onChange={(e) => setVals((v) => ({ ...v, [f.key]: e.target.value }))}
            // Enter saves and tests, as Enter saves every other form.
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !missing) void run()
            }}
          />
        </label>
      ))}
    </div>
  )
  const testRow = (
    <div className="test-row">
      <button
        type="button"
        className={!missing && c.status !== 'ok' ? 'btn primary' : 'btn'}
        // Not disabled while busy: focus would drop to the top of the page.
        disabled={!canFull || missing}
        aria-disabled={busy}
        aria-busy={busy}
        onClick={run}
      >
        {label}
      </button>
      {/* Said as it changes, for a screen reader. */}
      <span role="status" className="tnote-live">
        {note && !busy && (
          <span className={note.ok ? 'tnote tnote-ok' : 'tnote tnote-err'}>
            {note.ok && <Icon n="check" />}
            {note.text}
          </span>
        )}
      </span>
      {c.connected && canFull && (
        <ConfirmButton
          className="ghost danger"
          again="Click again to disconnect"
          onConfirm={() => void disconnect()}
        >
          Disconnect
        </ConfirmButton>
      )}
    </div>
  )
  // Once it can be connected here too.
  const someoneElse = canFull && c.guest && !(c.oauth && missing) && !dirty && <SignInLink c={c} />
  const notYet = !c.connected && c.status !== 'ok'
  const setup = direct ? (
    <div className="cd-direct">
      <p className="muted small">{c.hint}</p>
      {fields}
      {canFull && <KeyPage fields={c.fields} typed={vals} />}
      {testRow}
      {notYet && someoneElse}
      <Perms
        c={c}
        onReconnect={reconnect}
        someoneElse={c.status === 'ok' && !ends && someoneElse}
      />
    </div>
  ) : (
    <div className="steps">
      <div className="stp">
        <span className="stp-n">1</span>
        <div className="stp-b">
          <div className="stp-t">{c.guide[0].title}</div>
          <p className="muted small">{c.hint}</p>
          <Perms
            c={c}
            onReconnect={reconnect}
            someoneElse={c.status === 'ok' && !ends && someoneElse}
          />
          {c.callbackUrl && (
            <div className="field">
              <span className="flabel">Callback URL</span>
              <div className="cb-row">
                <code>{c.callbackUrl}</code>
                <CopyButton text={c.callbackUrl} />
              </div>
              {c.pastesBack && (
                <p className="muted small">
                  {c.platformName} takes only https addresses, and{' '}
                  {betterUrl(state.baseUrl)?.startsWith('https:') ? (
                    <>
                      your public URL is not one, though you opened this page at one.{' '}
                      <button type="button" className="link" onClick={() => go('settings/general')}>
                        Change it first
                      </button>
                    </>
                  ) : (
                    'this server has none. This one leads nowhere, which is fine: Connect shows you what to do.'
                  )}
                </p>
              )}
            </div>
          )}
          <div className="cd-acts">
            <Guide c={c} />
            {link && (
              <a className="ghost" href={link.href} target="_blank" rel="noreferrer">
                {link.label} <Icon n="ext" />
              </a>
            )}
          </div>
        </div>
      </div>
      <div className="stp">
        <span className="stp-n">2</span>
        <div className="stp-b">
          <div className="stp-t">{c.byHand ? 'Name it' : 'Paste your keys'}</div>
          {appFields.length > 0 && (
            <p className="muted small">
              {c.appOf
                ? c.app?.shared.length
                  ? `The ${c.appOf} API key is shared with ${andList(c.app.shared)}: a change here changes it there too.`
                  : `The ${c.appOf} API key is shared by every channel you add on this ${c.appOf} account.`
                : c.app?.shared.length
                  ? `The app keys are shared with ${andList(c.app.shared)}: a change here changes them there too.`
                  : 'The app keys are shared by every account you add on this app.'}
            </p>
          )}
          {fields}
          {c.keysUpdatedAt && !c.byHand && (
            <p className="muted small">
              Saved secrets can't be viewed again, only replaced. Last replaced{' '}
              {whenInText(c.keysUpdatedAt, tz)}.
            </p>
          )}
        </div>
      </div>
      <div className="stp">
        <span className="stp-n">3</span>
        <div className="stp-b">
          <div className="stp-t">
            {needsOAuth
              ? `Connect ${c.platformName}`
              : c.byHand
                ? 'Start using it'
                : 'Test the connection'}
          </div>
          {testRow}
          {notYet && c.stuck && (
            <details className="cd-stuck">
              <summary>{c.platformName} shows an error instead?</summary>
              <p className="muted small">{c.stuck}</p>
            </details>
          )}
          {notYet && someoneElse}
          {c.connected && c.longer && <p className="muted small">{c.longer}</p>}
        </div>
      </div>
    </div>
  )
  return (
    <div className="chan-detail" ref={box} tabIndex={-1}>
      <BackToList what="All accounts" onClick={onClose} />
      {signIn && <PasteBack c={c} link={signIn} onClose={() => setSignIn('')} />}
      <div className="cd-head">
        <Tile id={c.platform} short={c.short} />
        <div className="grow">
          <h2 className="cd-title" ref={title} tabIndex={-1}>
            {c.name}
          </h2>
          <p className="muted small">{settled && note?.ok ? note.text : c.about}</p>
        </div>
        <StatusChip c={c} />
      </div>
      {!c.enabled && (
        <div className="cd-off">
          <p className="muted">{c.name} is off.</p>
          {canFull && (
            <button
              type="button"
              className="btn primary"
              onClick={() => {
                // The button goes once it is on: focus moves to the account's name, not the page top.
                title.current?.focus()
                void onToggle(true)
              }}
            >
              Turn on {c.name}
            </button>
          )}
        </div>
      )}
      {c.status === 'expired' && (
        <div className="fail-box">
          <h3>
            <Icon n="warn" />
            <span>
              {c.name} {c.account ? 'needs to be reconnected' : 'is not connected'}
            </span>
          </h3>
          {c.lastError && <p>{c.lastError}</p>}
          {/* With keys pasted, signing in again cannot help: new keys can. */}
          <p>Posts will fail until you {c.connected ? 'reconnect it' : 'save new keys below'}.</p>
          {canFull && c.connected && (
            <div className="fail-acts">
              <button type="button" className="btn primary sm" onClick={reconnect}>
                Reconnect {c.name}
              </button>
              {someoneElse}
            </div>
          )}
        </div>
      )}
      {c.enabled && c.status === 'ok' && <FailedHere id={c.id} />}
      {c.enabled && c.held && (
        <div className="fail-box">
          <h3>
            <Icon n="warn" />
            <span>Fewer people see what you post here</span>
          </h3>
          <p>{c.held}</p>
        </div>
      )}
      {c.enabled && ends && (
        <div className="fail-box">
          <h3>
            <Icon n="warn" />
            <span>
              {c.name} signs {BRAND.name} out {ends}
            </span>
          </h3>
          <p>
            {c.platformName} cannot renew a sign-in. Reconnect it before then, or posts will fail.
          </p>
          {canFull && (
            <div className="fail-acts">
              <button type="button" className="btn primary sm" onClick={reconnect}>
                Reconnect {c.name}
              </button>
              {someoneElse}
            </div>
          )}
        </div>
      )}
      {c.enabled &&
        (c.choices.length > 1 ||
          (c.choices.length > 0 && !c.choices.some((a) => a.id === c.accountId))) && (
          <PostAs c={c} />
        )}
      {canFull && c.enabled && c.status === 'ok' && c.others.length > 0 && (
        <AlsoHere c={c} title={title} />
      )}
      {c.enabled && !settled && setup}
      {c.enabled && c.inbox && <InboxEvery c={c} />}
      {c.enabled && settled && <SlotZone c={c} />}
      {c.enabled && settled && c.hasPlace && <PlaceOn c={c} />}
      {canWrite && c.enabled && c.status === 'ok' && <AddToPosts c={c} />}
      {c.enabled && settled && (
        <details
          className="cd-setup"
          // Something went wrong meanwhile: the way to fix it is in there.
          open={unfolded || !fine}
          onToggle={(e) => setUnfolded(e.currentTarget.open)}
        >
          <summary>
            Setup{' '}
            <span className="muted small">
              {[
                c.byHand ? 'Name' : direct ? 'Server' : 'Keys',
                c.permissions.length > 0 && 'permissions',
                ...features.map((f) => FEATURES[f].label.split(':')[0]),
              ]
                .filter(Boolean)
                .join(', ')}
            </span>
          </summary>
          {setup}
        </details>
      )}
      {canFull && <Remove c={c} />}
    </div>
  )
}

/** Connected again, say: the posts that failed there meanwhile wait in the Queue. */
function FailedHere({ id }: { id: string }) {
  const { state, setShow } = useApp()
  const { go } = useRoute()
  const { data = [] } = useQuery({
    ...orpc.posts.list.queryOptions({ input: { status: ['failed'], channels: [id] } }),
    enabled: state.counts.failed > 0,
  })
  const n = data.filter((p) =>
    p.targets.some((t) => t.channelId === id && t.status === 'failed'),
  ).length
  if (!n || !state.counts.failed) return null
  return (
    <div className="fail-box">
      <h3>
        <Icon n="warn" />
        <span>{plural(n, 'post')} failed here</span>
      </h3>
      <div className="fail-acts">
        <button
          type="button"
          className="btn sm"
          onClick={() => {
            setShow(`ch:${id}`)
            go('queue?filter=failed')
          }}
        >
          Review
        </button>
      </div>
    </div>
  )
}

/** An account connected later: the posts already scheduled can go there too. */
function AddToPosts({ c }: { c: Channel }) {
  const n = useQuery(orpc.posts.countWithout.queryOptions({ input: { channel: c.id } })).data
  const [, one] = useOneAtATime()
  if (!n) return null
  return (
    <div className="cd-inbox">
      <p className="muted small">
        {n === 1
          ? `1 scheduled post does not go to ${c.name} yet. Add it, and the post goes out there too, at the same time.`
          : `${n} scheduled posts do not go to ${c.name} yet. Add it, and they go out there too, at the same times. A post that does not fit stays as it is.`}
      </p>
      <ConfirmButton
        className="btn sm"
        again={`Click again to add ${plural(n, 'post')}`}
        onConfirm={() =>
          void one(() =>
            act(api.posts.addChannel({ channel: c.id }), ({ done, left, why }) =>
              [
                done && `Added ${c.name} to ${plural(done, 'post')}.`,
                left && `${plural(left, 'post')} left as before. ${why[0]}`,
              ]
                .filter(Boolean)
                .join(' '),
            ),
          )
        }
      >
        Add to {n === 1 ? 'this post' : 'these posts'}
      </ConfirmButton>
    </div>
  )
}

/** Removes the account, after saying what goes with it. */
function Remove({ c }: { c: Channel }) {
  const [open, setOpen] = React.useState(false)
  // Focus follows the swap: to the warning when it opens, back to its button when it closes.
  const warning = React.useRef<HTMLDivElement>(null)
  const opener = React.useRef<HTMLButtonElement>(null)
  const moved = React.useRef(false)
  React.useEffect(() => {
    if (moved.current) (open ? warning : opener).current?.focus()
    moved.current = true
  }, [open])
  // A double-click removes it once, with no "Unknown channel" for the second click.
  const [busy, one] = useOneAtATime()
  return (
    <div className="cd-remove">
      {open ? (
        <div className="bk-restore" ref={warning} tabIndex={-1}>
          <span className="fhelp">
            Removes {c.name}
            {c.byHand ? '' : ' with its keys, replies and stats'}. Posts not out yet stop going
            there, and those with no other channel go back to drafts. Published ones stay in your
            history.
          </span>
          <div className="row">
            <button
              type="button"
              className="btn sm bk-danger"
              disabled={busy}
              onClick={() =>
                one(() =>
                  act(api.channels.remove({ id: c.id }), (r) =>
                    r.drafted
                      ? `Removed ${c.name}. ${plural(r.drafted, 'post')} with no other channel went back to drafts`
                      : `Removed ${c.name}`,
                  ),
                )
              }
            >
              Remove {c.name}
            </button>
            <button type="button" className="ghost" onClick={() => setOpen(false)}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <button type="button" className="ghost danger" ref={opener} onClick={() => setOpen(true)}>
          Remove account
        </button>
      )}
    </div>
  )
}

/** Which of the login's accounts (Facebook Pages, accounts at Buffer) posts go to. */
function PostAs({ c }: { c: Channel }) {
  const { canFull } = useApp()
  const [busy, setBusy] = React.useState(false)
  const set = async (accountId: string) => {
    setBusy(true)
    await act(
      api.channels.choose({ id: c.id, accountId }),
      (ch) => `${c.name} posts as ${ch.account?.name}`,
    )
    setBusy(false)
  }
  return (
    <div className="cd-inbox">
      <label className="field">
        <span className="flabel">Post as</span>
        <select
          className="input"
          value={c.accountId ?? ''}
          disabled={!canFull || busy}
          onChange={(e) => set(e.target.value)}
        >
          {/* The account it posted as is gone (removed from Buffer, say): one of these takes its place. */}
          {!c.choices.some((a) => a.id === c.accountId) && (
            <option value={c.accountId ?? ''} disabled>
              Pick an account
            </option>
          )}
          {c.choices.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
        </select>
      </label>
    </div>
  )
}

/** The other accounts the same sign-in reaches, each added with one press. */
function AlsoHere({ c, title }: { c: Channel; title: React.RefObject<HTMLElement | null> }) {
  const [busy, setBusy] = React.useState(false)
  const add = async ({ platform, id }: Channel['others'][number]) => {
    setBusy(true)
    await act(
      api.channels.addOther({ id: c.id, platform, accountId: id }),
      (ch) => `Added ${ch.account?.name}`,
    )
    setBusy(false)
    // Its button goes: focus moves to the account's name, not the page top.
    title.current?.focus({ preventScroll: true })
  }
  return (
    <div className="cd-inbox">
      <p className="flabel">Also in {c.appOf ? `your ${c.appOf}` : 'this login'}</p>
      <div className="cd-others">
        {c.others.map((a) => (
          <button
            key={a.id}
            type="button"
            className="btn sm"
            disabled={busy}
            onClick={() => add(a)}
          >
            <Icon n="plus" /> {a.name}
          </button>
        ))}
      </div>
      <p className="fhelp">Add one to post there too.</p>
    </div>
  )
}

/** Step-by-step popup, one step at a time, with this server's callback URL and scopes filled in. */
function Guide({ c }: { c: Channel }) {
  const [i, setI] = React.useState(-1)
  const stepTitle = React.useRef<HTMLHeadingElement>(null)
  const was = React.useRef(i)
  React.useEffect(() => {
    if (was.current >= 0 && i >= 0) stepTitle.current?.focus()
    was.current = i
  }, [i])
  const steps = c.guide
  const g = steps[i] // none while closed (-1)
  const last = i === steps.length - 1
  return (
    <>
      <button type="button" className="btn sm" onClick={() => setI(0)}>
        Step-by-step guide
      </button>
      {g && (
        <Modal onClose={() => setI(-1)} className="cm-dialog gd">
          <div className="gd-head">
            <Tile id={c.platform} short={c.short} />
            <div className="grow">
              <DialogTitle>Set up {c.platformName} for Wingpost</DialogTitle>
              <p className="muted small">
                Step {i + 1} of {steps.length}
              </p>
            </div>
            <button
              type="button"
              className="ghost icon"
              aria-label="Close guide"
              onClick={() => setI(-1)}
            >
              <Icon n="x" />
            </button>
          </div>
          <div className="gd-bar" aria-hidden="true">
            {steps.map((_, k) => (
              <span key={k} className={k <= i ? 'gd-dot gd-dot-on' : 'gd-dot'} />
            ))}
          </div>
          <div className="gd-body">
            {/* Focused on Next and Back, so the new step is read out. */}
            <h3 className="gd-t" tabIndex={-1} ref={stepTitle}>
              {g.title}
            </h3>
            <p className="gd-b">{g.text}</p>
            {g.link && (
              <a className="btn sm gd-link" href={g.link.href} target="_blank" rel="noreferrer">
                {g.link.label} <Icon n="ext" />
              </a>
            )}
            {g.copy && (
              <div className="field">
                <span className="flabel">{g.copy.label}</span>
                <div className="cb-row">
                  <code>{g.copy.value}</code>
                  <CopyButton text={g.copy.value} />
                </div>
              </div>
            )}
            {g.perms && (
              <ul className="perms">
                {c.permissions
                  .filter((p) => p.need !== 'optional' || !p.feature || c.features[p.feature])
                  .map((p) => (
                    <PermRow
                      key={p.id + p.feature}
                      p={p}
                      why={p.feature ? `${FEATURES[p.feature].label}. ${p.why}` : p.why}
                    />
                  ))}
              </ul>
            )}
          </div>
          <div className="gd-foot">
            {i > 0 && (
              <button type="button" className="btn" onClick={() => setI(i - 1)}>
                Back
              </button>
            )}
            <span className="grow" />
            <button type="button" className="btn primary" onClick={() => setI(last ? -1 : i + 1)}>
              {last ? 'Done' : 'Next'}
            </button>
          </div>
        </Modal>
      )}
    </>
  )
}

const NEED = { required: 'Required', optional: 'Optional', no: 'Leave off' } as const
const TAG = { required: 'required', optional: 'optional', no: 'off' } as const

function PermRow({
  p,
  why = p.why,
  miss,
}: {
  p: Channel['permissions'][number]
  why?: string
  miss?: string
}) {
  return (
    <li className="perm">
      <span className={`ptag ptag-${TAG[p.need]}`}>{NEED[p.need]}</span>
      <div className="perm-b">
        <code>{p.label}</code>
        <span className="muted small">{why}</span>
        {miss && <span className="perm-miss">{miss}</span>}
      </div>
    </li>
  )
}

/** What to allow on the platform's side: required for posting, optional per feature, and what to leave off. */
function Perms({
  c,
  onReconnect,
  someoneElse,
}: {
  c: Channel
  onReconnect: () => void
  someoneElse: React.ReactNode
}) {
  const { canFull } = useApp()
  if (!c.permissions.length) return null
  const setFeature = (feature: Feature, on: boolean) =>
    act(
      api.channels.setFeature({ id: c.id, feature, on }),
      `${on ? 'Turned on' : 'Turned off'} ${FEATURES[feature].name} for ${c.name}`,
    )
  const row = (p: Channel['permissions'][number]) => (
    <PermRow
      key={p.id}
      p={p}
      miss={p.granted === false ? `${c.platformName} did not grant this.` : undefined}
    />
  )
  const features = Object.keys(c.features) as Feature[]
  // Only what Wingpost asked for has a granted answer.
  const missing = c.connected && c.permissions.some((p) => p.granted === false)
  // A Meta configuration holds the permissions, so signing in again alone asks for the same ones.
  const configured = c.fields.some((f) => f.key === 'configId' && f.value)
  return (
    <div className="perms">
      <ul className="perm-list">
        {c.permissions.filter((p) => p.need !== 'no' && !p.feature).map(row)}
      </ul>
      {features.map((f) => (
        <div key={f} className={c.features[f] ? 'perm-group' : 'perm-group perm-group-off'}>
          <div className="perm-feat">
            <span className="grow">{FEATURES[f].label}</span>
            <Switch
              on={!!c.features[f]}
              onChange={(v) => setFeature(f, v)}
              label={`Use ${FEATURES[f].label}`}
              disabled={!canFull}
            />
          </div>
          <ul className="perm-list">{c.permissions.filter((p) => p.feature === f).map(row)}</ul>
          {!c.features[f] && (
            <p className="muted small perm-offn">Off. Wingpost won't ask for these.</p>
          )}
        </div>
      ))}
      {c.permissions.some((p) => p.need === 'no') && (
        <ul className="perm-list">{c.permissions.filter((p) => p.need === 'no').map(row)}</ul>
      )}
      {missing && canFull && (
        <div className="perm-acts">
          <span className="muted small">
            {configured
              ? 'Add the missing permissions to your configuration, then reconnect.'
              : 'Reconnect and allow the missing permissions.'}
          </span>
          <button type="button" className="btn sm" onClick={onReconnect}>
            Reconnect {c.name}
          </button>
          {someoneElse}
        </div>
      )}
    </div>
  )
}

/** Whose clock its posting times are on: yours, or that of readers elsewhere. */
function SlotZone({ c }: { c: Channel }) {
  const { canFull, tz } = useApp()
  const set = (timezone: string) =>
    act(
      api.channels.setTimezone({ id: c.id, timezone: timezone || null }),
      'Saved. Posts already scheduled stay at their time.',
    )
  return (
    <div className="cd-inbox">
      <label className="field">
        <span className="flabel">Time zone of its posting times</span>
        <select
          className="input"
          value={c.timezone ?? ''}
          disabled={!canFull}
          onChange={(e) => void set(e.target.value)}
        >
          <option value="">Yours: {tzLabel(tz)}</option>
          <ZoneOptions now={c.timezone} />
        </select>
      </label>
      <p className="muted small">
        For readers elsewhere: 9:00 there stays 9:00, also when their clocks change.
      </p>
    </div>
  )
}

/** Where your shop is, on every post: for people nearby. */
function PlaceOn({ c }: { c: Channel }) {
  const { canFull } = useApp()
  const facebook = c.look === 'facebook'
  const [busy, setBusy] = React.useState(false)
  const set = async (on: boolean) => {
    setBusy(true)
    await act(api.channels.setPlace({ id: c.id, on }), 'Saved')
    setBusy(false)
  }
  return (
    <div className="cd-inbox">
      <div className="perm-feat">
        <span className="grow">Add your place to posts</span>
        <Switch
          on={!!c.place}
          onChange={(v) => void set(v)}
          label={`Add your place to posts on ${c.name}`}
          disabled={!canFull || busy}
        />
      </div>
      <p className="muted small">
        {c.place
          ? `Each post says ${c.place}.`
          : `For a shop or café: each post says where you are, from the address of ${facebook ? 'your Page' : 'your Facebook Page'}, so people nearby find it.`}{' '}
        Not on stories{facebook && ' or videos'}.
      </p>
    </div>
  )
}

/** How often Wingpost looks for new replies on this channel. */
function InboxEvery({ c }: { c: Channel }) {
  const { canFull, tz } = useApp()
  const set = (minutes: number) =>
    act(
      api.channels.setInboxEvery({ id: c.id, minutes }),
      minutes ? 'Saved' : `Reply checks for ${c.name} are off`,
    )
  return (
    <div className="cd-inbox">
      <label className="field">
        <span className="flabel">Check for replies</span>
        <select
          className="input"
          value={c.inbox!.every}
          disabled={!canFull}
          onChange={(e) => set(Number(e.target.value))}
        >
          {c.inbox!.choices.map((x) => (
            <option key={x.minutes} value={x.minutes}>
              {x.label}
            </option>
          ))}
        </select>
      </label>
      {c.inbox!.note && (
        <p className="muted small">
          {c.inbox!.note}
          {c.inbox!.every > 0 && ' You can always check now from the inbox.'}
        </p>
      )}
      {c.inbox!.nextAt && (
        <p className="muted small">Next check: {whenInText(c.inbox!.nextAt, tz)}</p>
      )}
    </div>
  )
}
