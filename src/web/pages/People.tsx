import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { DialogTitle } from '@ui-sdk/react/dialog'
import * as React from 'react'

import { isName, NAMED_ON, type Person, plainName, sameName } from '../../app/from-channel'
import { companyIn, isNumber } from '../../app/platforms/companies'
import { useApp } from '../ctx'
import { api, orpc } from '../lib'
import { act, ConfirmButton, Icon, Modal } from '../ui'

/** An @name or #hashtag being typed: its words, and where in the text of `box` it starts and ends. */
export type Naming = {
  box: HTMLTextAreaElement
  sign: '@' | '#'
  words: string
  start: number
  end: number
}

/** The @name the cursor is at the end of, once it has two letters, or the #hashtag. */
export function naming(box: HTMLTextAreaElement): Naming | null {
  const end = box.selectionStart
  const before = box.value.slice(0, end)
  const name = /(?:^|[\s(])@([^\s@()]{2,}(?:@\S*)?)$/.exec(before)?.[1]
  const words = name ?? /(?:^|[\s(])#([\p{L}\p{M}\p{N}_]*)$/u.exec(before)?.[1]
  if (words === undefined) return null
  return { box, sign: name ? '@' : '#', words, start: end - words.length - 1, end }
}
/** Puts the whole word where it was being typed: as if typed, so the browser's own undo takes it back. */
export function putIn({ box, start, end }: Naming, word: string) {
  box.focus()
  box.setSelectionRange(start, end)
  document.execCommand('insertText', false, `${word} `)
}

type Channels = { id: string; look: string; people: boolean }[]

/** People on this channel these words find, asked for once the typing rests. */
function useFound(channel: Channels[number] | undefined, typed: string) {
  const [words, setWords] = React.useState('')
  React.useEffect(() => {
    const t = setTimeout(() => setWords(typed), 250)
    return () => clearTimeout(t)
  }, [typed])
  const asks = !!channel?.people
  const { data } = useQuery({
    ...orpc.posts.people.queryOptions({ input: { channel: channel?.id ?? '', words } }),
    enabled: words.length > 1 && asks,
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  })
  // Not those of the tab before, on one that cannot tell.
  return asks ? (data ?? []) : []
}

/**
 * Who that may be on the channels this text goes to: picked, the whole @name is put in. The same
 * @name is someone else on another platform, so while the text goes to several, a name of your own
 * stands for the one the person has on each.
 */
export function People({
  at,
  channels,
  onDone,
}: {
  at: Naming
  channels: Channels
  onDone: () => void
}) {
  const { state } = useApp()
  const [asking, setAsking] = React.useState(false)
  const [c] = channels
  // A company on LinkedIn has no @name to write there.
  const alone = c.look !== 'linkedin' && channels.every((x) => x.look === c.look)
  const found = useFound(alone ? c : undefined, at.words)
  const typed = plainName(at.words)
  const yours = state.general.people.filter((p) => plainName(p.name).startsWith(typed))
  const known = yours.find((p) => sameName(p.name, at.words))
  const names = [
    ...yours.map(({ name, on }) => ({
      handle: name,
      name: companyIn(Object.values(on)[0])?.name ?? Object.values(on)[0],
    })),
    ...found,
  ]
  const named = state.channels.some((x) => x.status !== 'need' && x.look in NAMED_ON)
  // @everyone is all of a Discord server, not one person.
  const asks = !alone && named && isName(at.words) && !/^(everyone|here)$/.test(at.words)
  if (!names.length && !asks) return null
  return (
    <div className="people" role="group" aria-label="People to mention">
      <span className="sr" role="status">
        {names.length === 1 ? '1 person' : `${names.length} people`} found
      </span>
      {names.map(({ handle, name }) => (
        <button
          key={handle}
          type="button"
          className="btn sm"
          title={name}
          onClick={() => {
            putIn(at, `@${handle}`)
            onDone()
          }}
        >
          <span className="one-line">
            @{handle} <span className="muted">{name}</span>
          </span>
        </button>
      ))}
      {asks && (
        <button type="button" className="btn sm" onClick={() => setAsking(true)}>
          Who is @{known?.name ?? at.words} on each platform?
        </button>
      )}
      {asking && (
        <Who name={at.words} known={known} onClose={() => setAsking(false)} onDone={onDone} />
      )}
    </div>
  )
}

/** The name one person has on each platform, for the short @name in your posts. */
function Who({
  name,
  known,
  onClose,
  onDone,
}: {
  name: string
  known?: Person
  onClose: () => void
  onDone: () => void
}) {
  const { state } = useApp()
  const [on, setOn] = React.useState(known?.on ?? {})
  const [busy, setBusy] = React.useState(false)
  const as = known?.name ?? name
  const connected = state.channels.filter((c) => c.status !== 'need')
  const looks = Object.keys(NAMED_ON).filter((l) => on[l] || connected.some((c) => c.look === l))
  // Those shown at first stay, also once emptied.
  const [shown] = React.useState(looks)
  const run = async (p: Promise<unknown>, done: string) => {
    setBusy(true)
    if (await act(p, done)) onDone()
    else setBusy(false)
  }
  return (
    <Modal onClose={onClose} className="cm-dialog gd">
      <form
        className="who"
        onSubmit={(e) => {
          e.preventDefault()
          e.stopPropagation()
          void run(api.mentions.save({ name: as, on }), `@${as} saved`)
        }}
      >
        <div className="gd-head">
          <div className="grow">
            <DialogTitle>Who is @{as}?</DialogTitle>
          </div>
          <button type="button" className="ghost icon" aria-label="Close" onClick={onClose}>
            <Icon n="x" />
          </button>
        </div>
        <div className="gd-body">
          <p className="muted small">
            Write @{as} in any post, and each channel gets the name entered here. A platform left
            empty, or one with no @names, gets “{as}”.
          </p>
          {shown.map((look) =>
            look === 'linkedin' ? (
              <OnLinkedIn
                key={look}
                name={as}
                numbered={connected.some((c) => c.companies === 'number')}
                value={on[look] ?? ''}
                onChange={(v) => setOn((now) => ({ ...now, [look]: v }))}
              />
            ) : (
              <Handle
                key={look}
                label={NAMED_ON[look]}
                channel={connected.find((c) => c.look === look && c.people)}
                name={as}
                value={on[look] ?? ''}
                onChange={(v) => setOn((now) => ({ ...now, [look]: v }))}
              />
            ),
          )}
        </div>
        <div className="gd-foot">
          {known && (
            <ConfirmButton
              className="lnk danger"
              onConfirm={() => void run(api.mentions.remove({ name: as }), `@${as} deleted`)}
            >
              Delete
            </ConfirmButton>
          )}
          <span className="grow" />
          <button className="btn primary" disabled={busy || !Object.values(on).some(Boolean)}>
            Save
          </button>
        </div>
      </form>
    </Modal>
  )
}

/** A company, which is tagged by its exact name and its page. */
function OnLinkedIn({
  name,
  numbered,
  value,
  onChange,
}: {
  name: string
  /** It takes the number of the page only. */
  numbered: boolean
  value: string
  onChange: (v: string) => void
}) {
  const [, was = name, at = ''] = /^(.*?)\s*(https:.*)$/.exec(value) ?? []
  const [as, setAs] = React.useState(was)
  const [page, setPage] = React.useState(at)
  const change = (a: string, p: string) => {
    setAs(a)
    setPage(p)
    onChange(p.trim() && `${a.trim()} ${p.trim()}`)
  }
  const company = companyIn(value)
  return (
    <>
      <label className="field">
        <span className="flabel">Page of a company on LinkedIn</span>
        <input
          className="input"
          type="url"
          value={page}
          placeholder="https://www.linkedin.com/company/…"
          autoComplete="off"
          onChange={(e) => change(as, e.target.value)}
        />
      </label>
      {page.trim() && (
        <label className="field">
          <span className="flabel">Its name, exactly as on that page</span>
          <input
            className="input"
            value={as}
            autoComplete="off"
            onChange={(e) => change(e.target.value, page)}
          />
        </label>
      )}
      {numbered && company && !isNumber(company.page) && (
        <p className="muted small">
          LinkedIn needs the number of the page. Press the number of employees on it, and enter the
          address that opens.
        </p>
      )}
    </>
  )
}

function Handle({
  label,
  channel,
  name,
  value,
  onChange,
}: {
  label: string
  channel?: Channels[number]
  name: string
  value: string
  onChange: (v: string) => void
}) {
  const typed = value.trim().replace(/^@/, '')
  const found = useFound(channel, typed || name).slice(0, 4)
  return (
    <div>
      <label className="field">
        <span className="flabel">{label}</span>
        <input
          className="input"
          value={value}
          placeholder="@name"
          autoCapitalize="none"
          autoCorrect="off"
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => onChange(e.target.value)}
        />
      </label>
      {!found.some((p) => p.handle === typed) && found.length > 0 && (
        <div className="people" role="group" aria-label={`People on ${label}`}>
          {found.map((p) => (
            <button
              key={p.handle}
              type="button"
              className="btn sm"
              title={p.name}
              onClick={() => onChange(`@${p.handle}`)}
            >
              <span className="one-line">
                @{p.handle} <span className="muted">{p.name}</span>
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
