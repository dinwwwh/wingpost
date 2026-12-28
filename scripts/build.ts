import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// Builds the web app into dist/web, then compiles one executable with the web app embedded.
//   bun scripts/build.ts                                -> dist/wingpost (bun compile: --aot, this machine only)
//   bun scripts/build.ts --no-aot                       -> dist/wingpost (bundled, like bun build --compile)
//   bun scripts/build.ts --no-aot --target=bun-linux-arm64   cross-compile (--aot can't)
import { $ } from 'bun'

import { BRAND } from '../src/brand'
import {
  buildWeb,
  fontFiles,
  laterFiles,
  licences,
  PUBLIC_DIR,
  WEB_ASSETS,
  withPwaHead,
} from '../src/web/assets'

const root = join(import.meta.dir, '..')
const webOut = join(root, WEB_ASSETS)
const aot = !Bun.argv.includes('--no-aot')
const target = Bun.argv.find((a) => a.startsWith('--target='))

rmSync(webOut, { recursive: true, force: true })
mkdirSync(webOut, { recursive: true })

await buildWeb(webOut)
for (const [path, file] of [...fontFiles(), ...laterFiles()])
  await Bun.write(join(webOut, path), file)
await Bun.write(join(webOut, 'licences.txt'), licences())
const htmlPath = join(webOut, 'index.html')
writeFileSync(htmlPath, withPwaHead(await Bun.file(htmlPath).text()))
const version = `${BRAND.version}-${Date.now().toString(36)}`
const sw = (await Bun.file(join(root, 'src/web/sw.js')).text()).replace('__VERSION__', version)
writeFileSync(join(webOut, 'sw.js'), sw)
cpSync(PUBLIC_DIR, webOut, { recursive: true })

const out = join(root, 'dist', BRAND.bin)
const flags = [
  'compile',
  // --trim-locales drops the Bun and Node APIs we never call and every locale but English (about
  // 10 MB); --no-compile-function-source drops source text kept only for fn.toString() (about 2 MB).
  ...(aot
    ? ['--trim-locales=en', '--no-compile-function-source']
    : [
        '--no-aot',
        '--minify',
        '--bytecode',
        '--no-compile-autoload-dotenv',
        '--no-compile-autoload-bunfig',
      ]),
  ...(target ? [target] : []),
  // Embedded as WEB_ASSETS/<path>: the path is kept relative to the folder bun runs in.
  `--asset=${WEB_ASSETS}`,
  'src/main.ts',
  '--outfile',
  out,
]
console.log(`$ bun ${flags.join(' ')}`)
await $`bun ${flags}`.cwd(root)
// Bun's ad hoc signature comes out invalid on Intel Macs; sign again so codesign and Gatekeeper accept it.
if (process.platform === 'darwin' && !target) await $`codesign --force --sign - ${out}`
console.log(`Built ${out}`)
