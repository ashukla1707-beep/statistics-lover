import { readdir } from 'node:fs/promises'
import { resolve } from 'node:path'

const directory = resolve('supabase/migrations')
const files = (await readdir(directory)).filter((file) => file.endsWith('.sql')).sort()
const versionPattern = /^(\d{14})_([a-z0-9]+(?:_[a-z0-9]+)*)\.sql$/
const versions = new Map()
const errors = []

for (const file of files) {
  const match = file.match(versionPattern)
  if (!match) {
    errors.push(file + ': expected YYYYMMDDHHMMSS_description.sql')
    continue
  }

  const version = match[1]
  const previous = versions.get(version)
  if (previous) {
    errors.push(version + ': duplicate migration version in ' + previous + ' and ' + file)
  } else {
    versions.set(version, file)
  }
}

if (errors.length) {
  process.stderr.write('Supabase migration check failed:\n' + errors.map((error) => ' - ' + error).join('\n') + '\n')
  process.exitCode = 1
} else {
  process.stdout.write('Supabase migration check passed (' + files.length + ' timestamped migration file(s)).\n')
}
