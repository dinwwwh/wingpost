import { readdirSync } from 'node:fs'
import { basename, join } from 'node:path'

import type { BunFile } from 'bun'
import { version } from 'pdfjs-dist/package.json'

import type { WebAssets } from '../core/server'

const NAMING = {
  entry: '[name].[ext]',
  chunk: 'assets/[name]-[hash].[ext]',
  asset: 'assets/[name]-[hash].[ext]',
}

/** PWA links that point at files the server makes (not bundled), added after the bundler runs. */
const PWA_HEAD =
  '<link rel="manifest" crossorigin="use-credentials" href="manifest.webmanifest"><link rel="icon" href="favicon.ico" sizes="48x48"><link rel="icon" href="favicon.svg" type="image/svg+xml"><link rel="apple-touch-icon" href="apple-touch-icon.png">'
export const withPwaHead = (html: string) => html.replace('</head>', PWA_HEAD + '</head>')

/** Bundles the web app with Bun.build. Used by `bun run dev` and by the build script. */
export async function buildWeb(outdir?: string) {
  const r = await Bun.build({
    entrypoints: [join(import.meta.dir, 'index.html')],
    outdir,
    naming: NAMING,
    publicPath: './',
    // Else every alphabet's font goes into the stylesheet: they are served beside it (`fontFiles`).
    external: ['*.woff', '*.woff2'],
    minify: !!outdir,
    sourcemap: outdir ? 'none' : 'inline',
    target: 'browser',
    define: { 'process.env.NODE_ENV': JSON.stringify(outdir ? 'production' : 'development') },
  })
  if (!r.success) throw new AggregateError(r.logs, 'Web build failed')
  return r
}

/** The fonts app.css imports, at the paths its stylesheet asks for them (one file per alphabet). */
export function fontFiles(): Map<string, BunFile> {
  const m = new Map<string, BunFile>()
  const modules = join(import.meta.dir, '../../node_modules')
  for (const g of [
    '@fontsource-variable/{inter,jetbrains-mono}/files/*-wght-normal.woff2',
    '@fontsource/instrument-serif/files/*.woff2',
  ])
    for (const f of new Bun.Glob(g).scanSync(modules))
      m.set(`assets/files/${basename(f)}`, Bun.file(join(modules, f)))
  return m
}

/** PDF.js, which the app loads when someone adds a PDF (see pdf.ts). */
export function pdfFiles(): Map<string, BunFile> {
  const from = join(import.meta.dir, '../../node_modules/pdfjs-dist/legacy/build')
  return new Map(
    ['pdf.min.mjs', 'pdf.worker.min.mjs'].map((f) => [
      `assets/pdfjs-${version}/${f}`,
      Bun.file(join(from, f)),
    ]),
  )
}

/** Where the build script writes the web app; the binary embeds it under this same path. */
export const WEB_ASSETS = 'dist/web'

/** Files in src/web/public (logo and app icons), served as they are at the base path. */
export const PUBLIC_DIR = join(import.meta.dir, 'public')
function publicFiles(): Map<string, Blob> {
  const m = new Map<string, Blob>()
  for (const f of readdirSync(PUBLIC_DIR)) m.set(f, Bun.file(join(PUBLIC_DIR, f)))
  return m
}

/** Service worker, kept at a fixed path so its scope is the base path. */
async function serviceWorker(version: string): Promise<Blob> {
  const src = await Bun.file(join(import.meta.dir, 'sw.js')).text()
  return new Blob([src.replace('__VERSION__', version)], { type: 'text/javascript' })
}

export async function loadWebAssets(): Promise<WebAssets> {
  // Compiled binary: use the web app embedded by scripts/build.ts. From source: build fresh.
  if (Bun.isStandaloneExecutable && !process.env.WINGPOST_DEV) {
    const files = new Map<string, Blob>()
    for (const f of Bun.embeddedFiles as BunFile[]) {
      if (f.name?.startsWith(WEB_ASSETS + '/')) files.set(f.name.slice(WEB_ASSETS.length + 1), f)
    }
    const html = files.get('index.html')
    if (html) {
      files.delete('index.html')
      return { indexHtml: await html.text(), files }
    }
  }
  const r = await buildWeb()
  const files = new Map<string, Blob>([...publicFiles(), ...fontFiles(), ...pdfFiles()])
  let indexHtml = ''
  for (const o of r.outputs) {
    const rel = o.path.replace(/^\.?\//, '').replace(/^.*?(assets\/)/, '$1')
    if (o.path.endsWith('.html')) indexHtml = withPwaHead(await o.text())
    else files.set(rel, new Blob([await o.arrayBuffer()], { type: o.type.split(';')[0] }))
  }
  files.set('sw.js', await serviceWorker(`dev-${Date.now()}`))
  return { indexHtml, files }
}
