import * as React from 'react'

import { useApp } from '../ctx'
import { api } from '../lib'
import { act, Brand, toast, useOneAtATime } from '../ui'
import { readable } from '../uploads'

/** Your name and logo, on the pages behind the links you send. */
export function ClientBrand() {
  const { state, canFull } = useApp()
  const pick = React.useRef<HTMLInputElement>(null)
  const [busy, one] = useOneAtATime()
  const { logo } = state.by
  const add = (file?: File) =>
    file &&
    one(async () => {
      const f = await readable(file, new AbortController().signal, () => {})
      if (f.size > 5_000_000) return toast('The logo is larger than 5 MB. Pick a smaller one.')
      const picture = (await dataUrl(f)).split(',')[1]
      await act(api.settings.setLogo({ picture }), 'Logo saved')
    })
  return (
    <section className="card">
      <div className="card-h">
        <h3>What others see</h3>
        <p>
          The pages behind the links you send, such as a plan for a client, have your workspace name
          and logo at the top. A wide logo stands there alone. New post can also put the logo on
          your photos.
        </p>
      </div>
      <div className="card-b">
        <div className="logo-row">
          <Brand by={state.by} />
          {canFull && (
            <>
              <input
                ref={pick}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/svg+xml"
                hidden
                aria-label="Logo"
                onChange={(e) => {
                  void add(e.target.files?.[0])
                  e.target.value = ''
                }}
              />
              <button
                type="button"
                className="btn sm"
                aria-disabled={busy}
                onClick={() => !busy && pick.current?.click()}
              >
                {logo ? 'Change the logo' : 'Add a logo'}
              </button>
              {logo && (
                <button
                  type="button"
                  className="ghost"
                  onClick={() => act(api.settings.setLogo({ picture: null }), 'Logo removed')}
                >
                  Remove
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </section>
  )
}

const dataUrl = (f: File) =>
  new Promise<string>((ok, fail) => {
    const r = new FileReader()
    r.addEventListener('load', () => ok(r.result as string))
    r.addEventListener('error', () => fail(new Error('This picture cannot be read.')))
    r.readAsDataURL(f)
  })
