import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { resolveVersion } from './run.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const repo = mkdtempSync(join(tmpdir(), 'ci-plan-run-'))
after(() => rmSync(repo, { recursive: true, force: true }))

const git = (...args) =>
	execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
const write = (path, text) => {
	mkdirSync(join(repo, dirname(path)), { recursive: true })
	writeFileSync(join(repo, path), text)
}
const commit = () => {
	git('add', '-A')
	git('commit', '-qm', 'step')
	return git('rev-parse', 'HEAD')
}

test('the plan module has last, current and next pointers and resolves current', () => {
	const versions = JSON.parse(readFileSync(join(here, 'versions.json'), 'utf8'))
	assert.deepEqual(Object.keys(versions).sort(), ['current', 'last', 'next'])
	assert.match(versions.current, /^\d+\.\d+\.\d+$/)
	const resolved = resolveVersion(here, 'current')
	assert.equal(resolved.version, versions.current)
	assert.match(resolved.file, new RegExp(`versions/${versions.current.replace(/\./g, '\\.')}/plan\\.mjs$`))
	assert.equal(resolveVersion(here, versions.current).version, versions.current)
	if (versions.last) assert.equal(resolveVersion(here, 'last').version, versions.last)
	if (versions.next) assert.equal(resolveVersion(here, 'next').version, versions.next)
})

test('an empty or unknown version pointer fails closed', () => {
	const empty = mkdtempSync(join(tmpdir(), 'ci-plan-versions-'))
	try {
		writeFileSync(join(empty, 'versions.json'), JSON.stringify({ last: null, current: null, next: null }))
		for (const pointer of ['last', 'current', 'next', 'main', '9.9.9']) {
			assert.throws(() => resolveVersion(empty, pointer), /version|pointer|module/i, pointer)
		}
	} finally {
		rmSync(empty, { recursive: true, force: true })
	}
})

test('the CLI runs the plan module the version pointer names', () => {
	const tools = realpathSync(mkdtempSync(join(tmpdir(), 'ci-plan-pointer-')))
	try {
		copyFileSync(join(here, 'run.mjs'), join(tools, 'run.mjs'))
		writeFileSync(join(tools, 'versions.json'), JSON.stringify({ last: null, current: '1.0.0', next: '2.0.0' }))
		writeFileSync(join(tools, 'map.json'), '{}')
		for (const version of ['1.0.0', '2.0.0']) {
			mkdirSync(join(tools, 'versions', version), { recursive: true })
			writeFileSync(join(tools, 'versions', version, 'plan.mjs'), `
				export const readOwners = () => ['one']
				export const changedPaths = () => null
				export const createPlan = () => ({ full: true, owners: [], jobs: ['from-${version}'], outputs: { jobs: 'taken', pages: 'taken' }, pages: {} })
			`)
		}
		for (const [pointer, version] of [['current', '1.0.0'], ['next', '2.0.0']]) {
			const output = join(tools, `output-${pointer}`)
			const run = spawnSync(process.execPath, [join(tools, 'run.mjs'), '--root', tools, '--map', 'map.json', '--version', pointer], {
				encoding: 'utf8',
				env: { ...process.env, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: '' },
			})
			assert.equal(run.status, 0, run.stderr)
			const text = readFileSync(output, 'utf8')
			assert.ok(text.includes(`jobs=["from-${version}"]\n`), text)
			assert.ok(text.includes('pages={}\n'), text)
		}
	} finally {
		rmSync(tools, { recursive: true, force: true })
	}
})

test('the CLI reads the map, writes GitHub outputs and scopes a pull request', () => {
	write('package.json', JSON.stringify({ workspaces: ['apps/*', 'packages/*'] }))
	write('apps/app/package.json', JSON.stringify({ name: '@test/app', dependencies: { '@test/lib': '*' }, scripts: { test: 'vitest' } }))
	write('packages/lib/package.json', JSON.stringify({ name: '@test/lib' }))
	write('packages/other/package.json', JSON.stringify({ name: '@test/other' }))
	write('.github/ci-map.json', JSON.stringify({
		schema: 1,
		ownerKind: 'workspaces',
		affectedEvents: ['pull_request'],
		fullWhen: { emptyPaths: false, missingPaths: true, unknownPaths: true },
		jobs: {
			test: { ownersScript: 'test', full: true, matrix: { shards: 2 } },
			pages: { pages: 'web', full: true },
		},
		pages: {
			web: {
				scope: ['apps/app/pages/'],
				routes: { '/': ['apps/app/pages/index.html'], '/about': ['apps/app/pages/about.html'] },
				shared: ['apps/app/pages/layout.html'],
			},
		},
		outputs: {
			full: { full: true },
			workspaces: { owners: 'affected' },
			test: { job: 'test' },
			pages: { pages: 'web' },
		},
	}))
	write('apps/app/pages/index.html', 'one')
	write('apps/app/pages/about.html', 'one')
	write('packages/lib/index.ts', 'one')
	git('init', '-q')
	git('config', 'user.name', 'Test')
	git('config', 'user.email', 'test@example.com')
	git('config', 'commit.gpgsign', 'false')
	const base = commit()
	write('packages/lib/index.ts', 'two')
	write('apps/app/pages/about.html', 'two')
	const head = commit()
	const dir = mkdtempSync(join(tmpdir(), 'ci-plan-output-'))
	try {
		const event = join(dir, 'event.json')
		const output = join(dir, 'output')
		writeFileSync(event, JSON.stringify({ pull_request: { base: { sha: base }, head: { sha: head } } }))
		const run = spawnSync(process.execPath, [join(here, 'run.mjs'), '--root', repo, '--map', '.github/ci-map.json'], {
			encoding: 'utf8',
			env: { ...process.env, GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: event, GITHUB_OUTPUT: output },
		})
		assert.equal(run.status, 0, run.stderr)
		const values = Object.fromEntries(readFileSync(output, 'utf8').trim().split('\n').map((line) => {
			const index = line.indexOf('=')
			return [line.slice(0, index), line.slice(index + 1)]
		}))
		assert.equal(JSON.parse(values.full), false)
		assert.deepEqual(JSON.parse(values.workspaces), ['@test/app', '@test/lib'])
		assert.equal(JSON.parse(values.test), true)
		assert.deepEqual(JSON.parse(values.pages), { web: ['/about'] })
		assert.deepEqual(JSON.parse(values.jobs), ['pages', 'test'])
		assert.deepEqual(JSON.parse(values.matrices), { test: { shard: [1, 2] } })
		const plan = JSON.parse(values.plan)
		assert.equal(plan.outputs.test, true)
		assert.deepEqual(plan.pages.web, ['/about'])
		assert.match(run.stdout, /affected only/)
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('the CLI plans a full run when the event is missing or not readable', () => {
	const dir = mkdtempSync(join(tmpdir(), 'ci-plan-noevent-'))
	try {
		const output = join(dir, 'output')
		const run = spawnSync(process.execPath, [join(here, 'run.mjs'), '--root', repo, '--map', '.github/ci-map.json'], {
			encoding: 'utf8',
			env: { ...process.env, GITHUB_EVENT_NAME: 'schedule', GITHUB_EVENT_PATH: join(dir, 'missing.json'), GITHUB_OUTPUT: output },
		})
		assert.equal(run.status, 0, run.stderr)
		const text = readFileSync(output, 'utf8')
		assert.match(text, /^full=true$/m)
		assert.match(text, /^jobs=\[.*"pages".*"test".*\]$/m)
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('the CLI refuses a map that is missing or names no known owners', () => {
	const dir = mkdtempSync(join(tmpdir(), 'ci-plan-badmap-'))
	try {
		const run = spawnSync(process.execPath, [join(here, 'run.mjs'), '--root', dir, '--map', '.github/ci-map.json'], {
			encoding: 'utf8',
			env: { ...process.env, GITHUB_EVENT_NAME: 'schedule' },
		})
		assert.notEqual(run.status, 0)
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('the reusable workflow calls the versioned module and exposes the plan outputs', () => {
	const workflow = readFileSync(join(root, '.github/workflows/change-plan.yml'), 'utf8')
	assert.match(workflow, /^on:\n\s+workflow_call:/m)
	for (const input of ['map', 'plan-ref', 'version']) assert.match(workflow, new RegExp(`\\n\\s+${input}:`))
	for (const output of ['plan', 'full', 'jobs', 'matrices', 'pages', 'messages', 'packages', 'cloud', 'checks', 'workspaces', 'typecheck', 'test', 'build', 'accounts', 'one_db', 'rls', 'a11y', 'qa_pages', 'i18n']) {
		assert.match(workflow, new RegExp(`\\n\\s+${output}:\\n(?:\\s+description:.*\\n)?\\s+value: \\$\\{\\{ jobs\\.plan\\.outputs\\.${output} \\}\\}`))
		assert.match(workflow, new RegExp(`\\n      ${output}: \\$\\{\\{ steps\\.plan\\.outputs\\.${output} \\}\\}`))
	}
	assert.match(workflow, /uses: actions\/checkout@[0-9a-f]{40} # v\d+\.\d+\.\d+/)
	assert.match(workflow, /repository: luca-sia\/\.github/)
	assert.match(workflow, /ref: \$\{\{ inputs\.plan-ref \}\}/)
	assert.match(workflow, /path: \.ci-plan-tools/)
	assert.match(workflow, /run\.mjs --root/)
	assert.match(workflow, /PLAN_MAP: \$\{\{ inputs\.map \}\}/)
	assert.match(workflow, /PLAN_VERSION: \$\{\{ inputs\.version \}\}/)
	assert.match(workflow, /--map "\$PLAN_MAP" --version "\$PLAN_VERSION"/)
	assert.doesNotMatch(workflow, /run:.*\$\{\{ inputs\./)
	assert.match(workflow, /runs-on: \[self-hosted, lucasia-ci\]/)
	assert.doesNotMatch(workflow, /(?:^|\s)cache:\s*(?:npm|pnpm|yarn)/)
})
