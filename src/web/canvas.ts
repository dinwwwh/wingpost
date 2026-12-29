/**
 * What is on a canvas as a file, null if it is too large for this device. Against tracking, some
 * browsers (LibreWolf, Tor) give noise instead, which would go out as the photo: looked at first.
 */
export async function fileOf(c: HTMLCanvasElement, type: string, quality?: number) {
  const red = document.createElement('canvas')
  red.width = red.height = 4
  const on = red.getContext('2d')!
  on.fillStyle = '#f00'
  on.fillRect(0, 0, 4, 4)
  // Brave's is so little that nobody sees it.
  const same = on
    .getImageData(0, 0, 4, 4)
    .data.every((x, i) => Math.abs(x - [255, 0, 0, 255][i % 4]) < 9)
  if (!same)
    throw new Error(
      'Your browser does not let websites read pictures, to stop tracking. Allow it for this site, or use another browser.',
    )
  return new Promise<Blob | null>((ok) => c.toBlob(ok, type, quality))
}
