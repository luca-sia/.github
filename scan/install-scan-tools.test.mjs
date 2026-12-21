import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const installer = fileURLToPath(new URL('install-scan-tools.sh', import.meta.url))
const realCurl = spawnSync('which', ['curl'], { encoding: 'utf8' }).stdout.trim()

function curlStub(dir, mode) {
  const bin = join(dir, 'bin')
  mkdirSync(bin, { recursive: true })
  const log = join(dir, 'curl.log')
  const file = join(bin, 'curl')
  writeFileSync(
    file,
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$CURL_LOG"
if [ "$CURL_MODE" = record ]; then
  exit 56
fi
args=()
for a in "$@"; do
  case "$a" in
    https://*) args+=("$CURL_REWRITE_URL") ;;
    *) args+=("$a") ;;
  esac
done
exec "$REAL_CURL" "\${args[@]}"
`,
  )
  chmodSync(file, 0o755)
  return { bin, log, env: { PATH: `${bin}:${process.env.PATH}`, CURL_LOG: log, CURL_MODE: mode, REAL_CURL: realCurl, CURL_REWRITE_URL: '' } }
}

test('passes the retry flags to curl', () => {
  const dir = mkdtempSync(join(tmpdir(), 'scan-tools-flags-'))
  try {
    const stub = curlStub(dir, 'record')
    const run = spawnSync('bash', [installer, join(dir, 'tools'), 'gitleaks'], { encoding: 'utf8', env: { ...process.env, ...stub.env } })
    assert.equal(run.status, 56)
    const args = readFileSync(stub.log, 'utf8')
    assert.match(args, /--retry 2/)
    assert.match(args, /--retry-all-errors/)
    assert.match(args, /--retry-delay 2/)
    assert.match(args, /--connect-timeout \d+/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('retries a download after the connection drops', async () => {
  let hits = 0
  const server = createServer((_req, res) => {
    hits += 1
    if (hits === 1) {
      res.destroy()
      return
    }
    res.writeHead(200, { 'content-type': 'application/octet-stream' })
    res.end('not a tarball')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const dir = mkdtempSync(join(tmpdir(), 'scan-tools-retry-'))
  try {
    const stub = curlStub(dir, 'forward')
    stub.env.CURL_REWRITE_URL = `http://127.0.0.1:${server.address().port}/pkg.tgz`
    await new Promise((resolve) => {
      const child = spawn('bash', [installer, join(dir, 'tools'), 'gitleaks'], { env: { ...process.env, ...stub.env }, stdio: 'ignore' })
      child.on('close', resolve)
    })
    assert.equal(hits, 2)
  } finally {
    await new Promise((resolve) => server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})
