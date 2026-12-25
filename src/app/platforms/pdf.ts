/**
 * A PDF with one JPEG a page, each page as large as its picture. The files go in as they are, so it
 * takes no memory of its own, and a PDF library would add 3.5 MB to the binary for this alone.
 */
export function pdfOf(pics: { file: Blob; width: number; height: number }[]): Blob {
  const out: (string | Blob)[] = []
  let at = 0
  const add = (x: string | Blob) => {
    out.push(x)
    // Only plain ASCII is written here: a character is a byte.
    at += typeof x === 'string' ? x.length : x.size
  }
  const starts: number[] = []
  const object = (head: string, data?: string | Blob) => {
    starts.push(at)
    add(`${starts.length} 0 obj\n${head}\n`)
    if (data !== undefined) {
      add('stream\n')
      add(data)
      add('\nendstream\n')
    }
    add('endobj\n')
  }
  add('%PDF-1.4\n')
  object('<< /Type /Catalog /Pages 2 0 R >>')
  // Three objects a page, from number 3 on: the page, what it draws, the picture.
  const kids = pics.map((_, i) => `${3 + i * 3} 0 R`).join(' ')
  object(`<< /Type /Pages /Count ${pics.length} /Kids [${kids}] >>`)
  for (const { file, width, height } of pics) {
    const n = starts.length + 1
    object(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Contents ${n + 1} 0 R /Resources << /XObject << /P ${n + 2} 0 R >> >> >>`,
    )
    const draw = `${width} 0 0 ${height} 0 0 cm /P Do`
    object(`<< /Length ${draw.length} >>`, draw)
    object(
      `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${file.size} >>`,
      file,
    )
  }
  const table = at
  const size = starts.length + 1
  add(`xref\n0 ${size}\n0000000000 65535 f \n`)
  for (const s of starts) add(`${String(s).padStart(10, '0')} 00000 n \n`)
  add(`trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${table}\n%%EOF\n`)
  return new Blob(out, { type: 'application/pdf' })
}
