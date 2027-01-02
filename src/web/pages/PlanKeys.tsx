// What a plan asks for before Wingpost can read it, or write in it that a post is out.
import * as React from 'react'

import { SHEET_SCRIPT } from '../../app/plan/sheet-script'
import { CopyButton } from '../ui'

/** For a Google Sheet that not everyone may see, or one in which rows are to be marked. */
export const SheetScript = ({ isPrivate }: { isPrivate?: true }) => (
  <details className="small" open={isPrivate}>
    <summary>
      {isPrivate
        ? 'Keep this sheet private'
        : 'Keep the sheet private, and mark its rows as published'}
    </summary>
    <p className="muted">
      Put a small script in the sheet. Through it Wingpost reads the sheet, and the photos in your
      Google Drive whose links are in it, without sharing them. And once a post is out, it sets its
      Status to Published and puts its link in an empty column named Link.
    </p>
    <ol className="muted">
      <li>
        In the sheet, open Extensions › Apps Script, and put this in place of what is there:{' '}
        <CopyButton text={SHEET_SCRIPT} label="Copy the script" />
      </li>
      <li>
        Press Deploy › New deployment, and pick Web app as its type. Let it execute as you, and give
        access to Anyone. Google warns that it does not know this app: it is your own.
      </li>
      <li>Copy the address of the web app, and paste it above. Show it to no one else.</li>
    </ol>
  </details>
)

/** A private board in Trello opens with a key, and a token that the key asks for. */
export function TrelloKey({ busy, onKey }: { busy: boolean; onKey: (key: string) => void }) {
  const [key, setKey] = React.useState('')
  const [token, setToken] = React.useState('')
  const own = key.trim()
  const ask = new URLSearchParams({
    expiration: 'never',
    scope: 'read,write',
    response_type: 'token',
    name: 'Wingpost',
    key: own,
  })
  return (
    <form
      className="field"
      onSubmit={(e) => {
        e.preventDefault()
        onKey(`${own}:${token.trim()}`)
      }}
    >
      <strong>This board is private</strong>
      <span className="muted small">
        Open{' '}
        <a href="https://trello.com/power-ups/admin" target="_blank" rel="noreferrer">
          Power-Ups in Trello
        </a>
        , press New, give it a name, and copy the API key it shows under API key.
      </span>
      <input
        className="input"
        aria-label="Your Trello key"
        placeholder="API key"
        autoComplete="off"
        required
        pattern="\s*[0-9a-f]{32}\s*"
        title="32 letters and numbers"
        value={key}
        onChange={(e) => setKey(e.target.value)}
      />
      {/^[\da-f]{32}$/.test(own) && (
        <>
          <span className="muted small">
            Now{' '}
            <a href={`https://trello.com/1/authorize?${ask}`} target="_blank" rel="noreferrer">
              let Wingpost in
            </a>
            , and copy the token Trello shows then.
          </span>
          <div className="row">
            <input
              className="input grow"
              type="password"
              aria-label="Your Trello token"
              placeholder="Token"
              autoComplete="off"
              required
              value={token}
              onChange={(e) => setToken(e.target.value)}
            />
            <button type="submit" className="btn" disabled={busy}>
              Get the posts
            </button>
          </div>
        </>
      )}
      <span className="muted small">
        Wingpost ticks a card off once its post is out, adds its link, and moves it to a list named
        Published or Posted if there is one. It keeps the key only if you follow this board.
      </span>
    </form>
  )
}
