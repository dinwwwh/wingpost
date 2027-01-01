import { useQuery } from '@tanstack/react-query'
import * as React from 'react'

import { WEEK_STARTS, type WeekStart } from '../../app/time'
import { PageLink, useApp, useRoute } from '../ctx'
import { api, hasInboxRules, NEW_POST, orpc } from '../lib'
import { act, CopyButton, Switch, toast } from '../ui'
import { Access } from './Access'
import { Activity } from './Activity'
import { Backup } from './Backup'
import { CalendarLink } from './CalendarLink'
import { ChannelsPanel } from './Channels'
import { ClientBrand } from './ClientBrand'
import { Feeds } from './Feeds'
import { Groups } from './Groups'
import { HideComments } from './HideComments'
import { LinksPage } from './LinksPage'
import { Mcp } from './Mcp'
import { Notifications, ProblemHook } from './Notifications'
import { OtherCalendars } from './OtherCalendars'
import { PublicUrl } from './Setup'
import { WatchWords } from './WatchWords'
import { ZoneOptions } from './ZoneOptions'

const TABS = [
  ['general', 'General', General],
  ['channels', 'Channels', Channels],
  ['planning', 'Planning', Planning],
  ['inbox', 'Inbox', InboxRules],
  ['notifications', 'Notifications', Notify],
  ['mcp', 'MCP', Mcp],
  ['access', 'Access', Access],
  ['activity', 'Activity', Activity],
  ['backup', 'Backup', Backup],
] as const

export function Settings() {
  const { state, canDraft, canFull } = useApp()
  const { path } = useRoute()
  // Not those with nothing in them, for who you are and the channels you have.
  const tabs = TABS.filter(([id]) =>
    id === 'planning' ? canDraft : id !== 'inbox' || (canFull && hasInboxRules(state.channels)),
  )
  // An unknown tab, such as one from an old link, opens General.
  const [tab, , Body] = tabs.find(([id]) => id === path.split('/')[1]) ?? tabs[0]
  // On a phone the tabs scroll sideways: the open one is brought into view, only sideways (the
  // page itself stays where it is), and only when another tab opens.
  const nav = React.useRef<HTMLElement>(null)
  React.useEffect(() => {
    const n = nav.current
    const on = n?.querySelector('.snav-on')
    if (!n || !on) return
    const a = on.getBoundingClientRect()
    const b = n.getBoundingClientRect()
    n.scrollLeft += a.left - b.left - (b.width - a.width) / 2
  }, [tab])
  return (
    <div className="set">
      <nav className="set-nav" aria-label="Settings" ref={nav}>
        {tabs.map(([id, l]) => (
          <PageLink
            key={id}
            to={`settings/${id}`}
            on={tab === id}
            className={tab === id ? 'snav snav-on' : 'snav'}
          >
            {l}
            {id === 'backup' && state.updates?.newer && (
              <span className="snav-new">New version</span>
            )}
          </PageLink>
        ))}
      </nav>
      <div className="set-body">
        <Body />
      </div>
    </div>
  )
}

function General() {
  const { state, canFull } = useApp()
  // Only what was changed here is saved: a field changed meanwhile in another tab or on another
  // device is not put back. The rest shows as saved now, a name trimmed or the default for an empty one.
  const saved = { ...state.general, sites: state.general.sites.join(', ') }
  const [edits, setEdits] = React.useState<Partial<typeof saved>>({})
  const [keepClock, setKeepClock] = React.useState(false)
  const g = { ...saved, ...edits }
  const setG = (next: typeof g) =>
    setEdits(
      Object.fromEntries(Object.entries(next).filter(([k, v]) => v !== saved[k as keyof typeof g])),
    )
  // Kept until the saved values are on screen, so the old ones never show in between.
  const save = async () => {
    if (await act(api.settings.saveGeneral({ ...edits, keepClock }), 'Settings saved')) {
      // What was typed while it was on its way stays, to save next.
      setEdits((now) => (now === edits ? {} : now))
      setKeepClock(false)
    }
  }
  return (
    <>
      <section className="card">
        <div className="card-h">
          <h3>Workspace</h3>
        </div>
        <div className="card-b">
          <div className="fields">
            <label className="field">
              <span className="flabel">Workspace name</span>
              <input
                className="input"
                value={g.workspaceName}
                maxLength={80}
                disabled={!canFull}
                form="general"
                onChange={(e) => setG({ ...g, workspaceName: e.target.value })}
              />
            </label>
            <PublicUrl />
            <label className="field">
              <span className="flabel">Time zone</span>
              <select
                className="input"
                value={g.timezone}
                disabled={!canFull}
                onChange={(e) => setG({ ...g, timezone: e.target.value })}
              >
                <ZoneOptions now={g.timezone} />
              </select>
            </label>
            {edits.timezone && state.counts.scheduled > 0 && (
              <label className="field">
                <span className="flabel">Posts already scheduled</span>
                <select
                  className="input"
                  value={keepClock ? 'clock' : 'moment'}
                  onChange={(e) => setKeepClock(e.target.value === 'clock')}
                >
                  <option value="moment">Go out at the same moment</option>
                  <option value="clock">Keep their time: 9:00 stays 9:00</option>
                </select>
              </label>
            )}
            <div className="field">
              <label className="flabel" htmlFor="default-time">
                Default posting time
              </label>
              <input
                id="default-time"
                className="input"
                type="time"
                value={g.defaultTime}
                disabled={!canFull}
                form="general"
                aria-describedby="default-time-why"
                onChange={(e) => setG({ ...g, defaultTime: e.target.value })}
              />
              <span className="fhelp" id="default-time-why">
                A new post starts with it, and channels with no posting times of their own use it.
              </span>
            </div>
            <label className="field">
              <span className="flabel">Week starts on</span>
              <select
                className="input"
                value={g.weekStart}
                disabled={!canFull}
                onChange={(e) => setG({ ...g, weekStart: e.target.value as WeekStart })}
              >
                {WEEK_STARTS.map((d) => (
                  <option key={d}>{d}</option>
                ))}
              </select>
            </label>
            <label className="field">
              <span className="flabel">Posts a week you aim for</span>
              <select
                className="input"
                value={g.weeklyGoal}
                disabled={!canFull}
                onChange={(e) => setG({ ...g, weeklyGoal: +e.target.value })}
              >
                <option value={0}>No goal</option>
                {[...new Set([1, 2, 3, 4, 5, 6, 7, 10, 14, 21, 28, 35, g.weeklyGoal])]
                  .filter((n) => n > 0)
                  .toSorted((a, b) => a - b)
                  .map((n) => (
                    <option key={n}>{n}</option>
                  ))}
              </select>
              <span className="fhelp">The Calendar shows how this week and the next stand.</span>
            </label>
            <div className="field">
              <label className="flabel" htmlFor="sites">
                Your website
              </label>
              <input
                id="sites"
                className="input"
                inputMode="url"
                autoCapitalize="none"
                placeholder="shop.com"
                value={g.sites}
                maxLength={1000}
                disabled={!canFull}
                form="general"
                aria-describedby="sites-why"
                onChange={(e) => setG({ ...g, sites: e.target.value })}
              />
              <span className="fhelp" id="sites-why">
                Links to it in your posts say which channel they are on (utm_source), so your
                visitor numbers can show where people come from.
              </span>
            </div>
            {state.general.sites.length > 0 && (
              <div className="field">
                <span className="flabel">Count clicks on those links</span>
                <div className="row">
                  <Switch
                    on={state.general.countClicks}
                    label="Count clicks on those links"
                    disabled={!canFull}
                    onChange={(on) =>
                      act(
                        api.settings.saveGeneral({ countClicks: on }),
                        on ? 'Clicks are counted from your next post on' : 'Turned off',
                      )
                    }
                  />
                  <span className="fhelp">
                    In new posts they look like{' '}
                    <span className="mono">
                      {state.baseUrl.replace(/^https?:\/\//, '')}go/a1b2c3d4
                    </span>{' '}
                    and lead on to the page. They work only while Wingpost is on, at this address.
                    Analytics shows the clicks of each channel and post. Nothing is kept of who.
                  </span>
                </div>
              </div>
            )}
          </div>
        </div>
        {canFull && (
          // The fields sit around the Public URL's own form, so they join this one by id: Enter saves.
          <form
            id="general"
            className="card-f"
            onSubmit={(e) => {
              e.preventDefault()
              void save()
            }}
          >
            <button type="submit" className="btn primary sm">
              Save changes
            </button>
          </form>
        )}
      </section>
      <ClientBrand />
      <LinksPage />
    </>
  )
}

/** Where posts come from, and what is around them in the Calendar. */
function Planning() {
  const { canFull } = useApp()
  return (
    <>
      <AnyPage />
      {canFull && (
        <>
          <Feeds />
          <OtherCalendars />
          <CalendarLink />
        </>
      )}
    </>
  )
}

function Notify() {
  const { canFull } = useApp()
  return (
    <>
      <Notifications />
      {canFull && <ProblemHook />}
    </>
  )
}

// Runs on the page it is clicked on: the words selected there, else its title, and its address.
const BOOKMARK = `javascript:void open('${NEW_POST}'+encodeURIComponent((String(getSelection()).trim()||document.title)+'\\n\\n'+location.href))`

/** React leaves out addresses that are scripts, so this is set by hand. A click here only says how. */
function asBookmark(a: HTMLAnchorElement | null) {
  if (!a) return
  a.href = BOOKMARK
  a.addEventListener('click', (e) => {
    e.preventDefault()
    toast('Drag it to your bookmarks bar')
  })
}

/** Ways to start a post from a page being read: a bookmark, or the share sheet on an iPhone. */
function AnyPage() {
  const [touch] = React.useState(() => matchMedia('(pointer: coarse)').matches)
  return (
    <section className="card">
      <div className="card-h">
        <h3>Post from any page</h3>
        <p>
          {touch
            ? 'On iPhone and iPad, a shortcut can open New post from the Share button. In Shortcuts, make one that is shown in the share sheet and takes URLs. Give it the action Open URLs, with this address and Shortcut Input right after it.'
            : 'Drag this button to your bookmarks bar. Click it on a page you are reading: New post opens with the words you selected there, or its title, and its link.'}
        </p>
      </div>
      <div className={touch ? 'card-b' : 'card-f'}>
        {touch ? (
          <div className="cb-row">
            <code>{NEW_POST}</code>
            <CopyButton text={NEW_POST} />
          </div>
        ) : (
          <a href={NEW_POST} ref={asBookmark} className="btn sm">
            Post with Wingpost
          </a>
        )}
      </div>
    </section>
  )
}

function Channels() {
  const { state } = useApp()
  const list = useQuery(orpc.channels.list.queryOptions())
  const on = state.channels.filter((c) => c.enabled)
  return (
    <>
      <div className="set-intro">
        <h3>Channels</h3>
        <p className="muted small">
          {on.length > 0 &&
            `${on.filter((c) => c.status === 'ok').length} of ${on.length} on and connected. `}
          Keys stay in your data folder. Once saved, they can be replaced but never shown again.
        </p>
      </div>
      <ChannelsPanel />
      {/* With the accounts above it, not before: they would push it away. One needs no group. */}
      {list.data && (state.channels.length > 1 || state.groups.length > 0) && <Groups />}
    </>
  )
}

/** What is kept from others, and what is looked for, as comments and posts come in. */
function InboxRules() {
  const { state } = useApp()
  const hide = state.channels.filter((c) => c.hide)
  const watch = state.channels.filter((c) => c.watch)
  return (
    <>
      {hide.length > 0 && <HideComments on={hide} />}
      {watch.length > 0 && <WatchWords on={watch} />}
    </>
  )
}
