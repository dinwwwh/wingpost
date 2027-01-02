import { Dialog, DialogBackdrop, DialogContent } from '@ui-sdk/react/dialog'
import { Switch as SdkSwitch, SwitchThumb } from '@ui-sdk/react/switch'
import { createToaster, Toast, ToastAction, ToastRegion, ToastTitle } from '@ui-sdk/react/toast'
import * as React from 'react'

import type { From } from '../app/services/client-brand'
import {
  type Channel,
  errMsg,
  isPhone,
  plural,
  type Post,
  PST,
  refresh,
  url,
  yourTurn,
} from './lib'

const P: Record<string, React.ReactNode> = {
  plane: <path d="m22 2-7 20-4-9-9-4 20-7z" />,
  copy: (
    <>
      <rect x="9" y="9" width="12" height="12" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </>
  ),
  arrow: <path d="M5 12h14M13 6l6 6-6 6" />,
  back: <path d="m15 18-6-6 6-6" />,
  up: <path d="m18 15-6-6-6 6" />,
  next: <path d="m9 18 6-6-6-6" />,
  cal: (
    <>
      <rect x="3" y="5" width="18" height="16" rx="2" />
      <path d="M16 3v4M8 3v4M3 10h18" />
    </>
  ),
  list: <path d="M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01" />,
  image: (
    <>
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <circle cx="8.5" cy="8.5" r="1.5" />
      <path d="m21 15-5-5L5 21" />
    </>
  ),
  inbox: (
    <>
      <path d="M22 12h-6l-2 3h-4l-2-3H2" />
      <path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" />
    </>
  ),
  chart: (
    <>
      <path d="M3 3v18h18" />
      <path d="M7 15v2M11 11v6M15 7v10M19 12v5" />
    </>
  ),
  gear: (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.6 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.6a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </>
  ),
  plus: <path d="M12 5v14M5 12h14" />,
  edit: <path d="M17 3a2.8 2.8 0 0 1 4 4L7.5 20.5 2 22l1.5-5.5z" />,
  crop: <path d="M6 2v16h16M2 6h16v16" />,
  cut: (
    <>
      <circle cx="6" cy="6" r="3" />
      <circle cx="6" cy="18" r="3" />
      <path d="M20 4 8.1 15.9M14.5 14.5 20 20M8.1 8.1 12 12" />
    </>
  ),
  x: <path d="M18 6 6 18M6 6l12 12" />,
  warn: (
    <>
      <path d="M12 9v4M12 17h.01" />
      <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" />
    </>
  ),
  check: <path d="M20 6 9 17l-5-5" />,
  ext: <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6M15 3h6v6M10 14 21 3" />,
  clock: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </>
  ),
  pause: <path d="M9 5v14M15 5v14" />,
  video: (
    <>
      <rect x="2" y="5" width="14" height="14" rx="2" />
      <path d="m22 8-6 4 6 4z" />
    </>
  ),
  mic: (
    <>
      <rect x="9" y="2" width="6" height="12" rx="3" />
      <path d="M5 11a7 7 0 0 0 14 0M12 18v4" />
    </>
  ),
  grid: <path d="M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z" />,
  refresh: (
    <>
      <path d="M20 11a8 8 0 0 0-14.3-4L3.5 9.5M4 13a8 8 0 0 0 14.3 4l2.2-2.5" />
      <path d="M3.5 4.5v5h5M20.5 19.5v-5h-5" />
    </>
  ),
  upload: <path d="M12 16V4M6 10l6-6 6 6M4 20h16" />,
  download: <path d="M12 4v12M6 10l6 6 6-6M4 20h16" />,
  lock: (
    <>
      <rect x="5" y="11" width="14" height="10" rx="1" />
      <path d="M8 11V7a4 4 0 0 1 8 0v4" />
    </>
  ),
  quote: <path d="M4 5v14M9 7h11M9 12h11M9 17h7" />,
  key: (
    <>
      <circle cx="7.5" cy="15.5" r="4.5" />
      <path d="m10.7 12.3 9.3-9.3M17 6l3 3M15 8l2 2" />
    </>
  ),
  trash: <path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6" />,
  comment: <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />,
  repost: (
    <>
      <path d="m17 1 4 4-4 4" />
      <path d="M3 11V9a4 4 0 0 1 4-4h14" />
      <path d="m7 23-4-4 4-4" />
      <path d="M21 13v2a4 4 0 0 1-4 4H3" />
    </>
  ),
  heart: (
    <path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1-1.1a5.5 5.5 0 0 0-7.8 7.8l1 1.1L12 21l7.8-7.5 1-1.1a5.5 5.5 0 0 0 0-7.8z" />
  ),
  share: <path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8M16 6l-4-4-4 4M12 2v13" />,
  reply: <path d="M9 17 4 12l5-5M20 18v-2a4 4 0 0 0-4-4H4" />,
  star: <path d="m12 2 3.1 6.3 6.9 1-5 4.9 1.2 6.8-6.2-3.2L5.8 21 7 14.2 2 9.3l6.9-1z" />,
  button: (
    <>
      <rect x="2.5" y="7" width="19" height="10" rx="2" />
      <path d="M8 12h8" />
    </>
  ),
  link: (
    <path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7L12 5M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7L12 19" />
  ),
  bookmark: <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" />,
  bars: <path d="M5 20v-6M12 20V4M19 20v-10" />,
  more: (
    <>
      <circle cx="5" cy="12" r="1" />
      <circle cx="12" cy="12" r="1" />
      <circle cx="19" cy="12" r="1" />
    </>
  ),
  thumb: (
    <path d="M7 10v11M15 5.9 14 10h5.8a2 2 0 0 1 2 2.3l-1.4 7A2 2 0 0 1 18.5 21H4a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1h3l4-8a3 3 0 0 1 4 3.9z" />
  ),
  globe: (
    <>
      <circle cx="12" cy="12" r="10" />
      <path d="M2 12h20M12 2a15 15 0 0 1 0 20M12 2a15 15 0 0 0 0 20" />
    </>
  ),
  play: <path d="M7 4v16l13-8z" />,
}

export function Icon({ n, size = 16 }: { n: keyof typeof P; size?: number }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {P[n]}
    </svg>
  )
}

/** The Serif W mark and the name, as the design system's Logos group asks. */
export function Brand({ by }: { by?: From }) {
  // On a page for someone with a link: who it is from. A wide logo has the name in it.
  if (by?.logo || by?.name)
    return (
      <div className="brand">
        {by.logo && (
          <img
            className="brand-logo"
            src={url(by.logo.src)}
            alt={by.logo.wide ? (by.name ?? '') : ''}
          />
        )}
        {by.name && !by.logo?.wide && <span className="brand-name">{by.name}</span>}
      </div>
    )
  return (
    <div className="brand">
      <svg className="brand-mark" viewBox="0 0 32 32" aria-hidden="true">
        <rect className="brand-tile" width="32" height="32" rx="1" />
        <path
          className="brand-w"
          transform="translate(5.2 23.4) scale(0.0262)"
          d="M432 10Q428 10 424.0 7.0Q420 4 418 -6L341 -316Q340 -324 335.0 -323.5Q330 -323 328 -316L242 -6Q239 4 235.5 7.0Q232 10 228 10Q224 10 219.5 7.0Q215 4 213 -6L55 -640Q48 -668 39.5 -679.0Q31 -690 11 -694L-4 -697Q-18 -700 -18 -710Q-18 -720 -3 -720H158Q172 -720 172 -709Q172 -700 157 -697L146 -695Q129 -692 124.5 -683.5Q120 -675 125 -653L243 -165Q245 -158 249.5 -158.0Q254 -158 256 -165L301 -328Q312 -366 312.0 -398.0Q312 -430 302 -469L260 -640Q253 -668 246.5 -680.0Q240 -692 229 -694L214 -697Q200 -700 200 -710Q200 -720 215 -720H352Q366 -720 366 -709Q366 -700 351 -697L340 -695Q327 -693 324.5 -684.0Q322 -675 327 -653L361 -510Q363 -503 367.5 -503.0Q372 -503 374 -510L410 -632Q421 -670 418.5 -682.0Q416 -694 407 -695L396 -697Q381 -700 381 -709Q381 -720 395 -720H490Q507 -720 507 -709Q507 -699 490 -697L479 -696Q466 -695 457.5 -680.0Q449 -665 439 -631L401 -500Q390 -463 389.5 -430.5Q389 -398 398 -359L443 -171Q445 -164 449.5 -164.0Q454 -164 455 -171L570 -632Q584 -690 552 -695L541 -697Q526 -700 526 -710Q526 -720 540 -720H652Q669 -720 669 -709Q669 -699 652 -697L641 -696Q628 -695 618.5 -680.5Q609 -666 601 -631L446 -6Q444 4 440.0 7.0Q436 10 432 10Z"
        />
        <rect className="brand-dot" x="23.6" y="20.2" width="3.2" height="3.2" />
      </svg>
      <span className="brand-name">Wingpost</span>
    </div>
  )
}

/** A message, with the links in it to tap. */
export const Linked = ({ text }: { text: string }) =>
  text.split(/(https?:\/\/\S+[^\s.,;:!?)\]"'”])/).map((s, i) =>
    i % 2 ? (
      <a key={i} className="link" href={s} target="_blank" rel="noreferrer">
        {s}
      </a>
    ) : (
      s
    ),
  )

/** What a post's state is, as a small mark. */
export const StateMark = ({ p }: { p: Post }) =>
  yourTurn(p) ? (
    <span className="ps ps-scheduled">For you to post</span>
  ) : (
    <span className={`ps ps-${p.status}`}>{PST[p.status]}</span>
  )

/** The mark of a channel. `title` is its name, for where nothing beside it says the platform. */
export function Tile({
  id,
  short,
  size,
  title,
}: {
  id: string
  short: string
  size?: 'sm' | 'xs'
  title?: string
}) {
  // A network through Zernio or Buffer is that network.
  const on = id.replace(/^(?:zernio|buffer)-/, '')
  return (
    <span className={['tile', size, `t-${on}`].filter(Boolean).join(' ')} title={title}>
      {/* A screen reader says the name, not the two letters. */}
      <span aria-hidden="true">{short}</span>
      {title && <span className="sr">{title}</span>}
    </span>
  )
}

/** A dialog from UI SDK (focus trap, Escape, backdrop click) with the canvas look; `onClose` on any close. */
export function Modal({
  onClose,
  className,
  initialFocus,
  children,
}: {
  onClose: () => void
  className: string
  /** A selector inside the dialog to focus first (by default, its first control). */
  initialFocus?: string
  children: React.ReactNode
}) {
  useStep(onClose)
  // The control that opened it may be gone, or go when the list refreshes (a deleted post's row):
  // what stands in its place now (the next post) takes the focus, else the page's title. The page
  // stays where it was scrolled.
  const [place] = React.useState(() =>
    document.activeElement === document.body
      ? undefined
      : document.activeElement?.getBoundingClientRect(),
  )
  React.useEffect(
    () => () =>
      void setTimeout(() => {
        const back = document.activeElement
        const lost = () => {
          if (document.activeElement !== document.body) return
          const next =
            place &&
            document
              .elementFromPoint(place.x + 8, place.y + 8)
              ?.closest<HTMLElement>('button:not([tabindex="-1"]), a')
          ;(next ?? document.getElementById('page-title'))?.focus({ preventScroll: true })
        }
        if (back === document.body) return lost()
        const watch = new MutationObserver(() => {
          if (back?.isConnected) return
          watch.disconnect()
          lost()
        })
        watch.observe(document.body, { childList: true, subtree: true })
        setTimeout(() => watch.disconnect(), 5000)
      }),
    [],
  )
  return (
    <Dialog
      open
      onOpenChange={(o: boolean) => {
        if (!o) onClose()
      }}
    >
      <DialogBackdrop className="cm-backdrop" />
      <DialogContent className={className} aria-describedby={undefined} initialFocus={initialFocus}>
        {children}
      </DialogContent>
    </Dialog>
  )
}

/**
 * Back (a phone's back gesture) closes what is open over the page, not the page: while `on`, that is
 * a step in history. Closed another way, it steps back off its own step, so the page's own step is
 * the one a page or week change lands on. A dialog over it has its own.
 */
function useStep(onBack: () => void, on = true, name: 'dialog' | 'over' = 'dialog') {
  const back = React.useEffectEvent(onBack)
  // Before the page changes under it: the browser keeps how far it was scrolled with the step.
  React.useLayoutEffect(() => {
    if (!on) return
    const id = Math.random()
    // Closed again before the step before it was gone: it needs none.
    let open = true
    const step = () => open && history.pushState({ [name]: id }, '')
    afterStep(step)
    const pop = () => {
      if (stepping || history.state?.[name] === id) return
      back()
      // It stays open while a save is on its way: the next Back is for it too.
      setTimeout(step)
    }
    addEventListener('popstate', pop)
    return () => {
      open = false
      removeEventListener('popstate', pop)
      if (history.state?.[name] === id) stepBack()
    }
  }, [on])
}

/**
 * On a phone, an opened conversation or file takes the place of its list. Back goes to the list,
 * where it was. The page's element gets the class `one-open`.
 */
export function useInPlaceOfList(
  page: React.RefObject<HTMLElement | null>,
  open: boolean,
  close: () => void,
) {
  const on = open && isPhone()
  useStep(close, on, 'over')
  const was = React.useRef<{ y: number; focus: Element | null } | null>(null)
  React.useLayoutEffect(() => {
    if (on) was.current = { y: scrollY, focus: document.activeElement }
    page.current?.classList.toggle('one-open', on)
    if (on) (page.current?.lastElementChild as HTMLElement | null)?.focus({ preventScroll: true })
    if (on || !was.current) return
    scrollTo(0, was.current.y)
    ;(was.current.focus as HTMLElement | null)?.focus({ preventScroll: true })
    was.current = null
  }, [on])
}

/** Above what `useInPlaceOfList` shows, on a phone only. */
export const BackToList = ({ what, onClick }: { what: string; onClick: () => void }) => (
  <button type="button" className="btn sm to-list" onClick={onClick}>
    <Icon n="back" /> {what}
  </button>
)

/** Set while a closed dialog steps back off its history step: what comes next waits for it. */
let stepping: Promise<void> | null = null
function stepBack() {
  const done = new Promise<void>((res) =>
    addEventListener(
      'popstate',
      () => {
        res()
        // Every listener of this one step sees it as ours.
        setTimeout(() => {
          if (stepping === done) stepping = null
        })
      },
      { once: true },
    ),
  )
  stepping = done
  history.back()
}
/** Runs `f` once a closed dialog's step is gone (at once when there is none). */
export const afterStep = (f: () => void) => {
  if (stepping) void stepping.then(f)
  else f()
}

/**
 * A page loaded again shows no dialog, so the steps of those that were open go before it is drawn:
 * it finds what was picked on it, and Back leaves it.
 */
export async function dropOldSteps() {
  while (history.state?.dialog || history.state?.over) {
    const gone = new Promise((res) => {
      addEventListener('popstate', () => res(true), { once: true })
      // Nothing is under it: a browser that opened its last page again without its history.
      setTimeout(res, 500)
    })
    history.back()
    if (!(await gone)) return
  }
}

/**
 * As `useState`, for what is picked on a page: kept with the page's step in history, so Back from
 * another page, or a reload, finds the page as it was left.
 */
export function useKept<T>(name: string, first: T) {
  const kept = (): T => history.state?.[name] ?? first
  const [value, set] = React.useState(kept)
  React.useEffect(
    () =>
      afterStep(() => {
        if (value === kept()) return
        try {
          history.replaceState({ ...history.state, [name]: value }, '')
        } catch {} // Safari takes no more than 100 in 10 seconds.
      }),
    [value],
  )
  return [value, set] as const
}

/** Which of several pictures shows, and the way to the others. */
export function Pages({
  page,
  of,
  onTurn,
}: {
  page: number
  of: number
  onTurn: (page: number) => void
}) {
  if (of < 2) return null
  const turn = (to: number, label: string, icon: 'back' | 'next') => (
    <button
      type="button"
      className="ghost icon"
      aria-label={label}
      aria-disabled={to < 0 || to === of}
      onClick={() => to >= 0 && to < of && onTurn(to)}
    >
      <Icon n={icon} />
    </button>
  )
  return (
    <div className="pages">
      {turn(page - 1, 'Picture before', 'back')}
      <span aria-live="polite">
        {page + 1} of {of}
      </span>
      {turn(page + 1, 'Next picture', 'next')}
    </div>
  )
}

/** A step that cannot be undone asks once: the first click arms it ("Click again to delete"), a second click does it. */
export function ConfirmButton({
  className,
  again = 'Click again to delete',
  label,
  onConfirm,
  children,
}: {
  className: string
  again?: string
  /** A fuller name for screen readers, when the button's text alone does not say what it acts on. */
  label?: string
  onConfirm: () => void
  children: React.ReactNode
}) {
  // When the first click was, or 0.
  const [armed, setArmed] = React.useState(0)
  React.useEffect(() => {
    if (!armed) return
    const t = setTimeout(() => setArmed(0), 4000)
    return () => clearTimeout(t)
  }, [armed])
  return (
    <button
      type="button"
      className={className}
      onClick={(e) => {
        if (!armed) {
          // Safari does not focus a clicked button, so leaving it would not be noticed.
          e.currentTarget.focus()
          return setArmed(e.timeStamp)
        }
        // The second click of a double-click is not a yes: "Click again" is always seen first.
        // An iPhone counts a double tap as two single ones (`detail` is 0 only for a key).
        if (e.detail > 1 || (e.detail && e.timeStamp - armed < 500)) return
        setArmed(0)
        onConfirm()
      }}
      // Enter held down clicks over and over.
      onKeyDown={(e) => e.repeat && e.key === 'Enter' && e.preventDefault()}
      onBlur={() => setArmed(0)}
      aria-label={armed ? undefined : label}
    >
      {armed ? again : children}
    </button>
  )
}

/**
 * Switch from UI SDK (keyboard, role=switch, aria-checked) with the canvas look. Shows what was
 * asked at once, and what is so when the change is done or refused.
 */
export function Switch({
  on,
  onChange,
  label,
  disabled,
}: {
  on: boolean
  onChange: (v: boolean) => unknown
  label: string
  disabled?: boolean
}) {
  const [asked, setAsked] = React.useState<{ on: boolean } | null>(null)
  return (
    <SdkSwitch
      className="switch"
      checked={asked?.on ?? on}
      onCheckedChange={async (v) => {
        const mine = { on: v }
        setAsked(mine)
        await onChange(v)
        // Pressed again meanwhile: that press has the last word.
        setAsked((now) => (now === mine ? null : now))
      }}
      aria-label={label}
      disabled={disabled}
    >
      <SwitchThumb className="knob" />
    </SdkSwitch>
  )
}

export function Seg<T extends string | number>({
  value,
  options,
  onChange,
  label,
  className = 'seg',
}: {
  value: T
  options: [T, React.ReactNode][]
  onChange: (v: T) => void
  label?: string
  className?: string
}) {
  return (
    <div className={className} role="group" aria-label={label}>
      {options.map(([v, l]) => (
        <button
          key={v}
          type="button"
          className={v === value ? 'seg-btn seg-on' : 'seg-btn'}
          aria-pressed={v === value}
          onClick={() => onChange(v)}
        >
          {l}
        </button>
      ))}
    </div>
  )
}

const toaster = createToaster()
/** Draws again every minute, so "today" and the time of day follow the clock in a tab left open. */
export function useMinute() {
  const [, tick] = React.useReducer((n: number) => n + 1, 0)
  React.useEffect(() => {
    const i = setInterval(tick, 60_000)
    return () => clearInterval(i)
  }, [])
}

/** Said again while it still shows, it is not stacked twice. */
export const toast = (msg: string) => toaster(msg, { id: msg })
export const toastError = (e: unknown) => {
  toaster.error(errMsg(e))
}
/** Says what was done, with a button that takes it back: for `ms`, or as long as other notes. */
export const toastUndo = (msg: string, undo: () => void, ms?: number) => {
  const id = toaster(msg, {
    action: {
      label: 'Undo',
      onAction: () => {
        undo()
        // Focus goes on to the next message, which then stays: not after a click.
        setTimeout(() => {
          const on = document.activeElement
          if (on?.closest('[data-slot="toast-region"]') && !on.matches(':focus-visible'))
            (on as HTMLElement).blur()
        })
      },
    },
  })
  if (ms) setTimeout(() => toaster.dismiss(id), ms)
  return id
}
/** The same, gone when this part of the page is. */
export function useUndo() {
  const said = React.useRef<string[]>([])
  React.useEffect(() => () => said.current.forEach((id) => toaster.dismiss(id)), [])
  return (msg: string, undo: () => void) => void said.current.push(toastUndo(msg, undo))
}

/** What was typed, once typing pauses: a search does not run on every key. */
export function useSettled(typed: string) {
  const [v, setV] = React.useState(typed)
  React.useEffect(() => {
    const t = setTimeout(() => setV(typed), 300)
    return () => clearTimeout(t)
  }, [typed])
  return v
}
/**
 * For Show more: once the new rows are in, focus goes to the first of them, as the button may be
 * gone with everything listed. Call what it returns when the button is pressed.
 */
export function useFocusNew(rows: string, loading: boolean) {
  const all = () => [...document.querySelectorAll<HTMLElement>(rows)]
  const from = React.useRef<{ last?: HTMLElement; had: Element | null } | null>(null)
  React.useEffect(() => {
    if (!from.current || loading) return
    const { last, had } = from.current
    from.current = null
    // Gone on to something else meanwhile (a reply): the focus stays there.
    const now = document.activeElement
    if (now !== had && now !== document.body) return
    const list = all()
    const next = last && list[list.indexOf(last) + 1]
    next?.focus({ preventScroll: true })
    next?.scrollIntoView({ block: 'nearest' })
  })
  return () => {
    from.current = { last: all().at(-1), had: document.activeElement }
  }
}
/** A box that finds things by their words. */
export function Find({
  value,
  onChange,
  what,
  hint = `Find ${what} by their words`,
  max = 100,
}: {
  value: string
  onChange: (v: string) => void
  what: string
  hint?: string
  max?: number
}) {
  return (
    <input
      type="search"
      className="input find"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      maxLength={max}
      placeholder={hint}
      aria-label={`Find ${what}`}
    />
  )
}

/**
 * One change at a time from a button or form: a second click while the first is on its way does
 * nothing (a double-click adds one account, not two). `busy` is for disabling the button.
 */
export function useOneAtATime() {
  const going = React.useRef(false)
  const [busy, setBusy] = React.useState(false)
  const run = async (f: () => Promise<unknown>) => {
    if (going.current) return
    going.current = true
    setBusy(true)
    try {
      await wait(f())
    } finally {
      going.current = false
      setBusy(false)
    }
  }
  return [busy, run] as const
}

let waits = 0
let waitsChanged = () => {}
/** While `p` is on its way, a bar at the top of the page says so: a press never seems to do nothing. */
export async function wait<T>(p: Promise<T>): Promise<T> {
  waits++
  waitsChanged()
  try {
    return await p
  } finally {
    waits--
    waitsChanged()
  }
}
const onWaits = (f: () => void) => {
  waitsChanged = f
  return () => {}
}
export const WaitBar = () =>
  React.useSyncExternalStore(onWaits, () => waits > 0) ? <Waiting /> : null
/** The bar. It comes into sight after a moment: a quick answer needs none. */
export const Waiting = () => <div className="waiting" role="progressbar" aria-label="Working" />

/**
 * Wait for a change, then refetch what is on screen. On success it toasts `done` (a message, or a
 * function of the result that returns one); on failure it toasts the error. True when it worked.
 */
export const act = <T,>(
  p: Promise<T>,
  done?: string | ((r: T) => string | void),
): Promise<boolean> => wait(change(p, done))
async function change<T>(
  p: Promise<T>,
  done?: string | ((r: T) => string | void),
): Promise<boolean> {
  try {
    const r = await p
    const msg = typeof done === 'function' ? done(r) : done
    if (msg) toast(msg)
    return true
  } catch (e) {
    toastError(e)
    return false
  } finally {
    // What is on screen is fresh by the time the caller goes on.
    await refresh().catch(() => {})
  }
}

export function Toasts() {
  return (
    <ToastRegion toaster={toaster} align="center">
      {(t) => (
        <Toast className="toast">
          <Icon n={t.type === 'error' ? 'warn' : 'check'} /> <ToastTitle />
          {t.action && <ToastAction />}
        </Toast>
      )}
    </ToastRegion>
  )
}

/**
 * Copies `text`. On a plain-http address (a home network) browsers have no clipboard API, so
 * it copies the old way; it says Copied only when that worked.
 */
export async function copy(text: string): Promise<boolean> {
  if (
    await navigator.clipboard?.writeText(text).then(
      () => true,
      () => false,
    )
  )
    return true
  const box = document.createElement('textarea')
  box.value = text
  box.style.position = 'fixed'
  box.style.opacity = '0'
  document.body.append(box)
  box.select()
  try {
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    box.remove()
  }
}

export function CopyButton({
  text,
  label = 'Copy',
  what,
  className = 'ghost',
}: {
  text: string
  label?: string
  /** What is copied, for a screen reader, where several are in a list. */
  what?: string
  className?: string
}) {
  const [said, setSaid] = React.useState('')
  return (
    <button
      type="button"
      className={className}
      onClick={async () => {
        setSaid((await copy(text)) ? 'Copied' : 'Couldn’t copy: select it and copy it yourself')
        setTimeout(() => setSaid(''), 2500)
      }}
    >
      <Icon n="copy" /> {said || label}
      {what && <span className="sr"> {what}</span>}
    </button>
  )
}

/** A shell command to copy, as `$ command`. */
export const CmdLine = ({ cmd }: { cmd: string }) => (
  <div className="cmdline">
    <span className="prompt">$</span>
    <code>{cmd}</code>
    <CopyButton text={cmd} className="tcopy" />
  </div>
)

export const STATUS_LABEL: Record<Channel['status'], string> = {
  off: 'Off',
  need: 'Not set up',
  ready: 'Not tested',
  ok: 'Connected',
  expired: 'Reconnect',
}
/** Signed out, or its last connection test failed. One not set up is refused when a post is saved. */
export const notConnected = (c: Pick<Channel, 'status' | 'lastError'>) =>
  c.status === 'expired' || (c.status === 'ready' && !!c.lastError)
/** What to press for one that is not connected. One whose keys never worked was not signed out. */
export const fixWord = (c: Pick<Channel, 'status' | 'account'>) =>
  c.status === 'expired' && c.account ? 'Reconnect' : 'Set up'
/** "in 3 days": when its sign-in runs out, in the last week of one that cannot be renewed (LinkedIn). */
export function endsIn(c: Pick<Channel, 'status' | 'signInEnds'>) {
  if (c.status !== 'ok' || !c.signInEnds) return null
  const days = Math.ceil((+c.signInEnds - Date.now()) / 86400_000)
  return days > 7 ? null : days > 0 ? `in ${plural(days, 'day')}` : 'any moment now'
}
export const StatusChip = ({ c }: { c: Pick<Channel, 'status' | 'account' | 'lastError'> }) =>
  notConnected(c) && fixWord(c) === 'Set up' ? (
    <span className="st st-need">Test failed</span>
  ) : (
    <span className={`st st-${c.status}`}>{STATUS_LABEL[c.status]}</span>
  )

/**
 * A screen that fails to draw says so, instead of leaving a blank page. On a page of the app (`path`)
 * the others still open.
 */
export class Broken extends React.Component<
  { path?: string; children: React.ReactNode },
  { path?: string; err?: unknown }
> {
  override state: { path?: string; err?: unknown } = {}
  static getDerivedStateFromError(err: unknown) {
    return { err }
  }
  static getDerivedStateFromProps({ path }: { path?: string }, was: { path?: string }) {
    return path === was.path ? null : { path, err: undefined }
  }
  override render() {
    const { path, children } = this.props
    if (!this.state.err) return children
    const why = errMsg(this.state.err)
    const reload = (
      <button type="button" className="btn primary" onClick={() => location.reload()}>
        Reload
      </button>
    )
    if (path !== undefined)
      return (
        <div className="empty">
          <p>This page cannot be shown: {why}</p>
          {reload}
        </div>
      )
    return (
      <div className="e-login">
        <main className="e-lmain">
          <h1 className="serif e-h1">Something went wrong</h1>
          <p className="muted e-lead">{why}</p>
          {reload}
        </main>
      </div>
    )
  }
}
