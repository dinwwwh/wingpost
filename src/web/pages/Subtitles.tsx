import * as React from 'react'

import { languageIn, languageName, LANGUAGES } from '../../app/subtitles'
import { wordsOf } from '../../app/words-of'
import { api } from '../lib'
import { act, Icon, useOneAtATime } from '../ui'

type Now = { subtitlesIn: string | null }

/** The subtitles of a video: a file with them, and the language they are in. Saved at once. */
export function Subtitles({
  m,
  onSaved,
}: {
  m: { id: string; subtitlesIn?: string | null }
  onSaved?: (now: Now) => void
}) {
  const pick = React.useRef<HTMLInputElement>(null)
  const [busy, one] = useOneAtATime()
  const id = React.useId()
  const lang = m.subtitlesIn
  const save = (to: { lang: string; text?: string } | null, done: string) =>
    one(async () => {
      if (await act(api.media.setSubtitles({ id: m.id, to }), done))
        onSaved?.({ subtitlesIn: to && to.lang })
    })
  const add = async (f: File) => {
    const text = await wordsOf(f, navigator.language)
    // Not told by the file: most likely the language of the person's own browser.
    const own = navigator.language.slice(0, 2)
    const lang = languageIn(f.name, text) ?? (LANGUAGES.includes(own) ? own : 'en')
    await save({ lang, text }, `Subtitles added, in ${languageName(lang)}`)
  }
  return (
    <div className="field subtitles">
      <span className="flabel" id={id}>
        Subtitles
      </span>
      {lang ? (
        <div className="row">
          <select
            aria-labelledby={id}
            className="input"
            value={lang}
            disabled={busy}
            onChange={(e) =>
              void save(
                { lang: e.target.value },
                `Subtitles are in ${languageName(e.target.value)} now`,
              )
            }
          >
            {LANGUAGES.map((x) => [languageName(x), x])
              .toSorted(([a], [b]) => a.localeCompare(b))
              .map(([name, x]) => (
                <option key={x} value={x}>
                  {name}
                </option>
              ))}
          </select>
          <button
            type="button"
            className="btn sm"
            disabled={busy}
            onClick={() => void save(null, 'Subtitles removed')}
          >
            Remove
          </button>
        </div>
      ) : (
        <button
          type="button"
          className="btn sm"
          disabled={busy}
          onClick={() => pick.current?.click()}
        >
          <Icon n="upload" /> Add an .srt or .vtt file
        </button>
      )}
      <span className="fhelp">
        For people who watch without sound. X, Bluesky, Facebook, YouTube, PeerTube and LinkedIn
        show them, LinkedIn in English only.
      </span>
      <input
        ref={pick}
        type="file"
        accept=".srt,.vtt,.sbv"
        hidden
        aria-label="Subtitle file"
        onChange={(e) => {
          const [f] = e.target.files ?? []
          if (f) void add(f)
          e.target.value = ''
        }}
      />
    </div>
  )
}

/** The same for a player, which shows them as the platforms will. */
export const SubtitleTrack = ({ src, lang }: { src: string; lang?: string | null }) =>
  lang && (
    <track
      key={lang}
      default
      kind="subtitles"
      src={`${src}?subtitles`}
      srcLang={lang}
      label={languageName(lang)}
    />
  )
