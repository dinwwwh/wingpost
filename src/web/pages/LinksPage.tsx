import * as React from 'react'

import { useApp } from '../ctx'
import { api } from '../lib'
import { act, CopyButton, Icon, Switch, Tile, useOneAtATime } from '../ui'
import { PrintCode } from './PrintCode'

/** The page for the one link of a profile on Instagram or TikTok ("link in bio"). */
export function LinksPage() {
  const { state, canFull } = useApp()
  const { on, url, ...saved } = state.linksPage
  /** What is typed and not saved yet. */
  const [edit, setEdit] = React.useState<typeof saved | null>(null)
  const [busy, one] = useOneAtATime()
  const { about, links, accounts } = edit ?? saved
  const withPage = state.channels.filter((c) => c.hasProfile)
  const rows = canFull ? [...links, { name: '', url: '' }] : links
  const set = (i: number, x: Partial<(typeof links)[number]>) =>
    setEdit({
      about,
      accounts,
      links: rows
        .map((l, n) => (n === i ? { ...l, ...x } : l))
        // The last row is for one more.
        .filter((l, n) => n < links.length || l.name || l.url),
    })
  const save = (to: boolean, done: string) =>
    act(
      api.settings.saveLinks({
        on: to,
        about,
        links: links.filter((l) => l.name || l.url),
        accounts,
      }),
      done,
    ).then((ok) => ok && setEdit((now) => (now === edit ? null : now)))
  return (
    <section className="card">
      <div className="card-h">
        <div className="row">
          <h3 className="grow">Your links page</h3>
          <Switch
            on={on}
            label="Your links page"
            disabled={!canFull}
            onChange={(to) => void one(() => save(to, to ? 'The page is on' : 'The page is off'))}
          />
        </div>
        <p>
          One page for the link in your bio on Instagram and TikTok, with your workspace name and
          logo. Below your own links it shows the posts from there that have a link in their text or
          under More options. Each photo leads to its link.
        </p>
      </div>
      {on && (
        <form
          className="card-b"
          onSubmit={(e) => {
            e.preventDefault()
            void one(() => save(true, 'Links page saved'))
          }}
        >
          <div className="cb-row">
            <code>{url}</code>
            <CopyButton text={url} />
          </div>
          <p className="fhelp">
            Put this address in your bio.{' '}
            <a href={url} target="_blank" rel="noreferrer">
              Open the page
            </a>
            {!state.isPublic && '. Others can open it only once this server has a public address'}
            {'. Links in the text of a post cannot be pressed there, so say “link in bio”.'}
          </p>
          {state.isPublic && <PrintCode link={url} name="our-links.png" />}
          <label className="field">
            <span className="flabel">About you</span>
            <input
              className="input"
              maxLength={200}
              readOnly={!canFull}
              value={about}
              onChange={(e) => setEdit({ about: e.target.value, links, accounts })}
            />
          </label>
          {rows.length > 0 && <span className="flabel">Links</span>}
          {rows.map((l, i) => (
            <div key={i} className="link-row">
              <input
                className="input"
                aria-label={`Name of link ${i + 1}`}
                placeholder="My shop"
                maxLength={60}
                readOnly={!canFull}
                value={l.name}
                onChange={(e) => set(i, { name: e.target.value })}
              />
              <input
                className="input"
                type="url"
                aria-label={`Address of link ${i + 1}`}
                placeholder="https://"
                readOnly={!canFull}
                value={l.url}
                onChange={(e) => set(i, { url: e.target.value })}
              />
              {canFull && i > 0 && i < links.length && (
                <button
                  type="button"
                  className="ghost up"
                  title="Move up"
                  aria-label={`Move link ${i + 1} up`}
                  onClick={() =>
                    setEdit({
                      about,
                      accounts,
                      links: links.with(i, links[i - 1]).with(i - 1, links[i]),
                    })
                  }
                >
                  <Icon n="up" />
                </button>
              )}
              {canFull && i < links.length && (
                <button
                  type="button"
                  className="ghost x"
                  title="Remove"
                  aria-label={`Remove link ${i + 1}`}
                  onClick={() =>
                    setEdit({ about, accounts, links: links.filter((_, n) => n !== i) })
                  }
                >
                  <Icon n="x" />
                </button>
              )}
            </div>
          ))}
          {withPage.length > 0 && (
            <div className="field">
              <span className="flabel" id="links-accounts">
                Your accounts, below the links
              </span>
              <div className="an-chs" role="group" aria-labelledby="links-accounts">
                {withPage.map((c) => {
                  const shown = accounts.includes(c.id)
                  return (
                    <button
                      key={c.id}
                      type="button"
                      className={shown ? 'anch anch-on' : 'anch'}
                      aria-pressed={shown}
                      disabled={!canFull}
                      onClick={() =>
                        setEdit({
                          about,
                          links,
                          accounts: shown
                            ? accounts.filter((id) => id !== c.id)
                            : [...accounts, c.id],
                        })
                      }
                    >
                      <Tile id={c.platform} short={c.short} size="sm" />
                      {c.name}
                    </button>
                  )
                })}
              </div>
            </div>
          )}
          {canFull && (
            <div>
              <button type="submit" className="btn sm" disabled={busy || !edit}>
                Save
              </button>
            </div>
          )}
        </form>
      )}
    </section>
  )
}
