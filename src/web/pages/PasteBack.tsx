import { DialogTitle } from '@ui-sdk/react/dialog'
import * as React from 'react'

import { api, type Channel } from '../lib'
import { act, Icon, Modal, Tile, useOneAtATime } from '../ui'

/**
 * Signing in where the platform cannot send the person back to this server, as it is not on https:
 * they paste the address their browser ended at.
 */
export function PasteBack({
  c,
  link,
  onClose,
}: {
  c: Channel
  /** The platform's page to sign in on. */
  link: string
  onClose: () => void
}) {
  const [address, setAddress] = React.useState('')
  const [busy, one] = useOneAtATime()
  async function finish(e: React.FormEvent) {
    e.preventDefault()
    await one(async () => {
      if (await act(api.channels.pasteBack({ id: c.id, address }), `${c.name} connected`)) onClose()
    })
  }
  return (
    <Modal onClose={onClose} className="cm-dialog gd">
      <div className="gd-head">
        <Tile id={c.platform} short={c.short} />
        <div className="grow">
          <DialogTitle>Connect {c.platformName}</DialogTitle>
        </div>
        <button type="button" className="ghost icon" aria-label="Close" onClick={onClose}>
          <Icon n="x" />
        </button>
      </div>
      <form className="gd-body" onSubmit={finish}>
        <p className="gd-b">
          Sign in and allow access. Your browser then ends at a page that does not open: that is
          fine. Copy the whole address of that page and paste it here.
        </p>
        <a className="btn sm gd-link" href={link} target="_blank" rel="noreferrer">
          Sign in on {c.platformName} <Icon n="ext" />
        </a>
        <label className="field">
          <span className="flabel">Address of the page that does not open</span>
          <input
            className="input mono"
            type="text"
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            value={address}
            placeholder={`${c.callbackUrl}?code=…`}
            onChange={(e) => setAddress(e.target.value)}
          />
        </label>
        <div className="fail-acts">
          <button type="submit" className="btn primary" disabled={busy || !address.trim()}>
            {busy ? 'Connecting…' : 'Connect'}
          </button>
        </div>
      </form>
    </Modal>
  )
}
