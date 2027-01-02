import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'

import type { BunFile } from 'bun'

import { dependencies } from '../../package.json'
import type { WebAssets } from '../core/server'

const NAMING = {
  entry: '[name].[ext]',
  chunk: 'assets/[name]-[hash].[ext]',
  asset: 'assets/[name]-[hash].[ext]',
}

/** PWA links that point at files the server makes (not bundled), added after the bundler runs. */
const PWA_HEAD =
  '<link rel="manifest" crossorigin="use-credentials" href="manifest.webmanifest"><link rel="icon" href="favicon.ico" sizes="48x48"><link rel="icon" href="favicon.svg" type="image/svg+xml"><link rel="apple-touch-icon" href="apple-touch-icon.png">'
/**
 * Also names the parts of the app's code, which the page would else ask for one after the other. The
 * service worker keeps what is named here; the pages for others go without (server.ts).
 */
export const withHead = (html: string, parts: string[]) =>
  html.replace(
    '</head>',
    PWA_HEAD +
      parts
        .filter((p) => !html.includes(p))
        .map((p) => `<link data-app rel="modulepreload" href="./${p}">`)
        .join('') +
      '</head>',
  )
/** The path of a built file in the app. */
const pathOf = (o: { path: string }) => o.path.replace(/^.*?(assets\/)/, '$1')
export const partsOf = (r: Awaited<ReturnType<typeof buildWeb>>) =>
  r.outputs.filter((o) => o.kind === 'chunk' && o.path.endsWith('.js')).map(pathOf)

/** Bundles the web app with Bun.build. Used by `bun run dev` and by the build script. */
export async function buildWeb(outdir?: string) {
  const r = await Bun.build({
    entrypoints: [join(import.meta.dir, 'index.html')],
    outdir,
    naming: NAMING,
    // A page for others loads without the app (main.tsx).
    splitting: true,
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

/**
 * The page an AI app shows in the chat (app/services/in-chat.ts), all in one file: such an app may
 * load nothing from here. So it does without our fonts too.
 */
export async function chatPage() {
  const r = await Bun.build({
    entrypoints: [join(import.meta.dir, 'in-chat.html')],
    external: ['*.woff', '*.woff2'],
    compile: true,
    minify: true,
    target: 'browser',
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  return (await r.outputs[0].text()).replaceAll(/@font-face\s*{[^}]*}/g, '')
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

/** Large libraries, which the app loads when they are needed (see pdf.ts, video.ts and heic.ts). */
export function laterFiles(): Map<string, BunFile> {
  const modules = join(import.meta.dir, '../../node_modules')
  const pdfjs = `assets/pdfjs-${dependencies['pdfjs-dist']}`
  const mediabunny = `assets/mediabunny-${dependencies.mediabunny}`
  const libheif = `assets/libheif-${dependencies['libheif-js']}`
  return new Map(
    [
      [`${pdfjs}/pdf.min.mjs`, 'pdfjs-dist/legacy/build/pdf.min.mjs'],
      [`${pdfjs}/pdf.worker.min.mjs`, 'pdfjs-dist/legacy/build/pdf.worker.min.mjs'],
      [`${mediabunny}/mediabunny.min.mjs`, 'mediabunny/dist/bundles/mediabunny.min.mjs'],
      [`${libheif}/libheif-bundle.mjs`, 'libheif-js/libheif-wasm/libheif-bundle.mjs'],
    ].map(([to, from]) => [to, Bun.file(join(modules, from))]),
  )
}

/** The licences of all that Wingpost is built with, which ask to come along with every copy. */
export function licences(): Blob {
  const modules = join(import.meta.dir, '../../node_modules')
  const names = new Set(Object.keys(dependencies))
  const texts = [
    'Wingpost is built with the software below. The source of each is at https://www.npmjs.com/package/ and its name. It runs on Bun, whose licences are at https://bun.com/docs/project/license, and the Docker image holds the GNU C Library from Debian (LGPL-2.1-or-later).',
  ]
  // Grows while it is read: what each one needs is added at the end.
  for (const name of names) {
    const dir = join(modules, name)
    if (!existsSync(dir)) continue
    const p = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    for (const d of Object.keys(p.dependencies ?? {})) names.add(d)
    const own = readdirSync(dir).filter((f) => /^(licen[sc]e|copying|notice)/i.test(f))
    const said = own.map((f) => readFileSync(join(dir, f), 'utf8'))
    // omggif says it at the top of its code instead.
    if (!own.length)
      said.push(readFileSync(join(dir, p.main), 'utf8').match(/^(\/\/.*\n)+/)?.[0] ?? '')
    texts.push([`${name} ${p.version} (${p.license})`, ...said].map((t) => t.trim()).join('\n\n'))
  }
  return new Blob([texts.join(`\n\n${'-'.repeat(72)}\n\n`)], { type: 'text/plain;charset=utf-8' })
}

/** Where the build script writes it, beside the web app. */
export const CHAT_PAGE = 'in-chat.html'

/** Where the build script writes the web app, which the binary then embeds. */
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
  // In the binary: the web app embedded by scripts/build.ts. It also sets IN_BINARY, so that what
  // follows, and all of Bun's bundler with it (70 MB), is left out. From source: build fresh.
  if (process.env.IN_BINARY) {
    const files = new Map<string, Blob>()
    // The path of each: "dist/web/…" in an --aot binary, "web/…" in a bundled one.
    for (const f of Bun.embeddedFiles as BunFile[])
      if (f.name) files.set(f.name.replace(/^(dist\/)?web\//, ''), f)
    const html = files.get('index.html')
    if (!html) throw new Error('The web app is missing from this binary. Build it again.')
    const inChat = files.get(CHAT_PAGE)!
    files.delete('index.html')
    files.delete(CHAT_PAGE)
    return { indexHtml: await html.text(), chatPage: await inChat.text(), files }
  }
  const [r, inChat] = await Promise.all([buildWeb(), chatPage()])
  const files = new Map<string, Blob>([...publicFiles(), ...fontFiles(), ...laterFiles()])
  let indexHtml = ''
  for (const o of r.outputs) {
    if (o.path.endsWith('.html')) indexHtml = withHead(await o.text(), partsOf(r))
    else files.set(pathOf(o), new Blob([await o.arrayBuffer()], { type: o.type.split(';')[0] }))
  }
  files.set('licences.txt', licences())
  files.set('sw.js', await serviceWorker(`dev-${Date.now()}`))
  return { indexHtml, chatPage: inChat, files }
}
