import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const lock = readFileSync(join(here, 'semgrep-requirements.txt'), 'utf8')
const overrides = readFileSync(join(here, 'semgrep-overrides.txt'), 'utf8')

const pin = (text, name) => text.match(new RegExp(`^${name}==([^\\s]+)`, 'm'))?.[1]

test('wcmatch is locked at 13.0 or later, past the multi-star ReDoS advisories', () => {
  const v = pin(lock, 'wcmatch')
  assert.ok(v && Number.parseFloat(v) >= 13, `locked wcmatch ${v}`)
})

test('the override that lets semgrep take wcmatch 13 is recorded and matches the lock', () => {
  assert.equal(pin(overrides, 'wcmatch'), pin(lock, 'wcmatch'))
  assert.match(overrides, /wcmatch~=8/, 'the reason names the semgrep requirement')
  assert.match(lock, /--override .*semgrep-overrides\.txt/, 'the lock header records the override')
})

test('every locked package carries a hash', () => {
  const blocks = lock.split(/\n(?=[A-Za-z0-9_.-]+==)/).filter((b) => /^[A-Za-z0-9_.-]+==/.test(b))
  assert.ok(blocks.length > 50)
  for (const b of blocks) assert.match(b, /--hash=sha256:[0-9a-f]{64}/, b.split('\n')[0])
})

test('the installer installs the hash-locked file as is, without re-resolving it', () => {
  const sh = readFileSync(join(here, 'install-scan-tools.sh'), 'utf8')
  assert.match(sh, /pip install [^\n]*--require-hashes[^\n]*--no-deps/)
})
