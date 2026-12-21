import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const workflow = readFileSync(fileURLToPath(new URL('../.github/workflows/secret-and-code-scan.yml', import.meta.url)), 'utf8')

test('takes a required tools-ref input', () => {
  assert.match(workflow, /tools-ref:\n(?: {8}.*\n)*? {8}required: true/)
})

test('every checkout of the shared repository uses tools-ref', () => {
  const blocks = workflow.split(/\n(?= {6}- uses: )/).filter((block) => /repository: luca-sia\/\.github\n/.test(block))
  assert.equal(blocks.length, 2, 'one checkout of luca-sia/.github in each job')
  for (const block of blocks) assert.match(block, /ref: \$\{\{ inputs\.tools-ref \}\}\n/)
})
