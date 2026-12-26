import type * as PdfJs from 'pdfjs-dist'
import { version } from 'pdfjs-dist/package.json'

import { cut } from '../app/platforms/count'

export const isPdf = (f: File) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name)

/** As large as any platform shows a photo. */
const LONGEST = 2048

/**
 * The pages of a PDF (a carousel made in Canva, slides), each as a photo with its words as alt text,
 * so that it can go to every channel. PDF.js is large, so it is loaded when the first one comes.
 */
export async function pagesOf(file: File, signal: AbortSignal) {
  const at = new URL(`assets/pdfjs-${version}/`, document.baseURI).href
  const parts = [`${at}pdf.min.mjs`, `${at}pdf.worker.min.mjs`]
  // Fetched first: with no connection this fails as every request does, while a browser may keep
  // an import that failed until the page is opened again.
  await Promise.all(parts.map((x) => fetch(x)))
  const pdfjs: typeof PdfJs = await import(parts[0])
  pdfjs.GlobalWorkerOptions.workerSrc = parts[1]
  const task = pdfjs.getDocument({ data: await file.arrayBuffer() })
  try {
    const pdf = await task.promise
    if (pdf.numPages > 100) throw new Error(`${file.name} has more than 100 pages.`)
    const out = []
    for (let n = 1; n <= pdf.numPages && !signal.aborted; n++) {
      const page = await pdf.getPage(n)
      const size = page.getViewport({ scale: 1 })
      const viewport = page.getViewport({ scale: LONGEST / Math.max(size.width, size.height) })
      const canvas = document.createElement('canvas')
      canvas.width = Math.round(viewport.width)
      canvas.height = Math.round(viewport.height)
      await page.render({ canvas, viewport }).promise
      const photo = await new Promise<Blob | null>((ok) => canvas.toBlob(ok, 'image/jpeg', 0.92))
      if (!photo) throw new Error(`Page ${n} of ${file.name} could not be read.`)
      // iPhones keep the memory of a canvas until it is made small.
      canvas.width = canvas.height = 0
      const name = `${file.name.replace(/\.pdf$/i, '')} ${n}.jpg`
      const words = (await page.getTextContent()).items.map((x) => ('str' in x ? x.str : ''))
      // As much alt text as every platform takes.
      const alt = cut(words.join(' ').replace(/\s+/g, ' ').trim(), 1000)
      out.push({ file: new File([photo], name, { type: 'image/jpeg' }), alt })
    }
    return out
  } catch (e) {
    const { name } = e as Error
    if (name === 'PasswordException')
      throw new Error(`${file.name} is locked with a password.`, { cause: e })
    if (name === 'InvalidPDFException')
      throw new Error(`${file.name} is not a PDF we can read.`, { cause: e })
    throw e
  } finally {
    void task.destroy()
  }
}
