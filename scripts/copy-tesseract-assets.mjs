import { cp, mkdir, readdir, rm, stat } from 'node:fs/promises'
import { resolve } from 'node:path'

const source = resolve('node_modules/tesseract.js-core')
const destination = resolve('public/ocr-core')
const requiredFiles = [
  'tesseract-core-lstm.wasm.js',
  'tesseract-core-lstm.wasm',
  'tesseract-core-simd-lstm.wasm.js',
  'tesseract-core-simd-lstm.wasm',
  'tesseract-core-relaxedsimd-lstm.wasm.js',
  'tesseract-core-relaxedsimd-lstm.wasm',
]

const available = new Set(await readdir(source))
const missing = requiredFiles.filter((file) => !available.has(file))
if (missing.length) {
  throw new Error('Missing Tesseract core assets: ' + missing.join(', '))
}

await rm(destination, { recursive: true, force: true })
await mkdir(destination, { recursive: true })
for (const file of requiredFiles) {
  await cp(resolve(source, file), resolve(destination, file))
}
process.stdout.write('Copied ' + requiredFiles.length + ' pinned Tesseract core assets to public/ocr-core.\n')

// TikZJax is self-hosted so the site's strict same-origin CSP can load its
// script, worker, WebAssembly, fonts, and TeX package files without CDN access.
const tikzSource = resolve('node_modules/@planktimerr/tikzjax/dist')
const tikzDestination = resolve('public/vendor/tikzjax')
const requiredTikzAssets = [
  'tikzjax.js',
  'run-tex.js',
  'fonts.css',
  'tex.wasm.gz',
  'core.dump.gz',
  'tex_files',
]
for (const asset of requiredTikzAssets) {
  const assetPath = resolve(tikzSource, asset)
  try {
    const info = await stat(assetPath)
    if (asset === 'tex_files' && !info.isDirectory()) throw new Error('not a directory')
    if (asset !== 'tex_files' && !info.isFile()) throw new Error('not a file')
  } catch {
    throw new Error('TikZJax ' + asset + ' is missing from the pinned package distribution.')
  }
}
await rm(tikzDestination, { recursive: true, force: true })
await mkdir(tikzDestination, { recursive: true })
await cp(tikzSource, tikzDestination, { recursive: true })
process.stdout.write('Copied complete TikZJax 1.0.8 runtime to public/vendor/tikzjax.\n')
