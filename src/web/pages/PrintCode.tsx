import { encode, renderSVG } from 'uqr'

import { fileOf } from '../canvas'
import { saveFile } from '../sheet'
import { Icon, toastError } from '../ui'

/** The code that opens a link, as a picture sharp enough to print. */
async function picture(link: string) {
  const { data, size } = encode(link, { border: 2 })
  const dot = Math.ceil(1200 / size)
  const c = document.createElement('canvas')
  c.width = c.height = size * dot
  const g = c.getContext('2d')!
  g.fillStyle = '#fff'
  g.fillRect(0, 0, c.width, c.height)
  g.fillStyle = '#000'
  data.forEach((row, y) => row.forEach((dark, x) => dark && g.fillRect(x * dot, y * dot, dot, dot)))
  return fileOf(c, 'image/png')
}

/** A QR code of a link, to print and put up. `name`: of the file. */
export function PrintCode({ link, name }: { link: string; name: string }) {
  return (
    <div className="print-code">
      <div
        className="qr"
        role="img"
        aria-label="QR code of this link"
        dangerouslySetInnerHTML={{ __html: renderSVG(link, { border: 2 }) }}
      />
      <div>
        <p className="muted small">
          To print: people scan it with the camera of their phone, and the page opens.
        </p>
        <button
          type="button"
          className="btn sm print-code-get"
          onClick={() =>
            void picture(link)
              .then((file) => file && saveFile(name, file))
              .catch(toastError)
          }
        >
          <Icon n="download" /> Download the code
        </button>
      </div>
    </div>
  )
}
