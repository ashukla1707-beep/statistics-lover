import { cp, mkdir, readdir, rm } from 'node:fs/promises'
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
