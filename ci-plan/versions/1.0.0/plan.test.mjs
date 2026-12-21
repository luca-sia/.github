import assert from 'node:assert/strict'
import { test } from 'node:test'
import { changedPaths, createPlan, matchPattern, readOwners } from './plan.mjs'

const sha = (c) => c.repeat(40)
const pr = { pull_request: { base: { sha: sha('a') }, head: { sha: sha('b') } } }

const owner = (id, over = {}) => ({
	id,
	paths: [`${id}/`],
	imports: [],
	reads: [],
	deps: [],
	scripts: {},
	...over,
})

const owners = [
	owner('runtime', { paths: ['runtime/'], reads: ['apps/cloud'] }),
	owner('apps/cloud', { imports: ['runtime'] }),
	owner('lib', { paths: ['packages/lib/'], scripts: { test: 'vitest' } }),
	owner('app', { paths: ['apps/app/'], imports: ['lib'], scripts: { typecheck: 'tsc', test: 'vitest' } }),
	owner('reader', { paths: ['packages/reader/'], reads: ['lib'] }),
	owner('reader2', { paths: ['packages/reader2/'], reads: ['reader'] }),
	owner('top', { paths: ['apps/top/'], imports: ['reader'] }),
	owner('tools-shell', { paths: ['tools/'], scripts: {} }),
	owner('web', { paths: ['apps/web/'], deps: ['forms'], scripts: { build: 'build' } }),
	owner('forms', { paths: ['packages/forms/'] }),
	owner('other', { paths: ['packages/other/'] }),
]

const map = {
	schema: 1,
	affectedEvents: ['pull_request'],
	fullWhen: { emptyPaths: false, missingPaths: true, unknownPaths: true },
	shared: {
		paths: ['runtime/src/verifier/'],
		documents: { paths: ['docs/**', '*.md'], readers: ['runtime', 'apps/cloud'] },
	},
	alwaysOwners: ['tools-shell'],
	jobs: {
		typecheck: { ownersScript: 'typecheck', full: true, matrix: { shard: [1, 2] } },
		test: { ownersScript: 'test', full: true },
		cloud: { owners: ['apps/cloud'], full: true },
		build: { owners: ['web'], full: true },
		pages: { pages: 'web', full: true },
		messages: { messages: 'i18n', full: true },
		qa: { ownerTree: ['web'], full: false, events: ['workflow_dispatch'] },
	},
	pages: {
		web: {
			scope: ['apps/web/'],
			routes: {
				'/': ['apps/web/app/index.html'],
				'/services': ['apps/web/app/services.html'],
			},
			shared: ['apps/web/app/layout.html', 'apps/web/app/css/'],
			ignore: ['apps/web/docs/**'],
		},
	},
	messages: {
		i18n: {
			scopes: [
				{ prefix: 'apps/app/messages/', source: 'en-GB' },
				{ prefix: 'apps/web/messages/', source: 'en-GB' },
			],
		},
	},
	outputs: {
		full: { full: true },
		workspaces: { owners: 'coverage' },
		affected: { owners: 'affected' },
		checks: { owners: 'filtered', only: ['app', 'lib', 'tools-shell'] },
		cloud: { owner: 'apps/cloud' },
		typecheck: { job: 'typecheck' },
		test: { job: 'test' },
		pages: { pages: 'web' },
		messages: { messages: 'i18n' },
	},
}

const plan = (paths, event = 'pull_request', custom = map, customOwners = owners) =>
	createPlan(custom, customOwners, paths, event)

test('path matching handles folders, exact files, single segment stars and trees', () => {
	assert.equal(matchPattern('apps/web/', 'apps/web/a.html'), true)
	assert.equal(matchPattern('apps/web/', 'apps/web-other/a.html'), false)
	assert.equal(matchPattern('*.md', 'README.md'), true)
	assert.equal(matchPattern('*.md', 'docs/a.md'), false)
	assert.equal(matchPattern('docs/**', 'docs/a/b.md'), true)
	assert.equal(matchPattern('apps/*/src', 'apps/web/src'), true)
	assert.equal(matchPattern('apps/*/src', 'apps/web/tests/src'), false)
})

test('a changed package selects its importers, with non-propagating readers last', () => {
	const result = plan(['packages/lib/src/index.ts'])
	assert.equal(result.full, false)
	assert.deepEqual(result.owners, ['app', 'lib', 'reader'])
	assert.deepEqual(result.outputs.affected, ['app', 'lib', 'reader'])
	assert.ok(!result.owners.includes('top'))
	assert.ok(!result.owners.includes('reader2'))
	assert.ok(!result.owners.includes('packages/other'))
	assert.deepEqual(result.outputs.workspaces, ['app', 'lib', 'reader', 'tools-shell'])
	assert.deepEqual(result.outputs.checks, ['app', 'lib', 'tools-shell'])
	assert.equal(result.outputs.cloud, false)
	assert.equal(result.outputs.typecheck, true)
	assert.equal(result.outputs.test, true)
	assert.deepEqual(result.jobs, ['test', 'typecheck'])
	assert.deepEqual(result.matrices.typecheck, { shard: [1, 2] })
})

test('an unrelated change starts no gated job', () => {
	const result = plan(['packages/other/src/index.ts'])
	assert.equal(result.full, false)
	assert.deepEqual(result.outputs.affected, ['other'])
	assert.equal(result.outputs.cloud, false)
	assert.equal(result.outputs.typecheck, false)
	assert.equal(result.outputs.test, false)
	assert.deepEqual(result.jobs, [])
	assert.deepEqual(result.outputs.workspaces, ['other', 'tools-shell'])
})

test('documents select their readers without forcing a full run', () => {
	for (const path of ['docs/runbooks/ci.md', 'README.md']) {
		const result = plan([path])
		assert.equal(result.full, false, path)
		assert.deepEqual(result.outputs.affected, ['apps/cloud', 'runtime'], path)
		assert.equal(result.outputs.cloud, true, path)
	}
	assert.equal(plan(['apps/app/README.md']).full, false)
	assert.deepEqual(plan(['apps/app/README.md']).outputs.affected, ['app'])
})

test('shared files and unknown paths force a full run', () => {
	for (const path of ['runtime/src/verifier/check.ts', '.github/workflows/ci.yml', 'scripts/unknown.mjs']) {
		const result = plan(['apps/app/a.ts', path])
		assert.equal(result.full, true, path)
		assert.deepEqual(result.outputs.affected, owners.map((entry) => entry.id).sort(), path)
		assert.deepEqual(result.outputs.checks, ['app', 'lib', 'tools-shell'], path)
		assert.deepEqual(result.outputs.pages, ['/', '/services'], path)
		assert.deepEqual(result.pages.web, ['/', '/services'], path)
	}
})

test('an unreadable or empty diff follows the map fullWhen rules', () => {
	assert.equal(plan(null).full, true)
	assert.equal(plan([]).full, false)
	assert.deepEqual(plan([]).jobs, [])
	assert.deepEqual(plan([]).outputs.workspaces, ['tools-shell'])
	assert.deepEqual(plan([]).outputs.checks, ['tools-shell'])
	const strict = { ...map, fullWhen: { ...map.fullWhen, emptyPaths: true } }
	assert.equal(plan([], 'pull_request', strict).full, true)
	assert.equal(plan(null, 'pull_request', { ...map, fullWhen: { missingPaths: false } }).full, true)
})

test('every event outside affectedEvents is full validation', () => {
	for (const event of ['push', 'schedule', 'workflow_dispatch', 'merge_group', undefined]) {
		const result = createPlan(map, owners, ['apps/app/a.ts'], event)
		assert.equal(result.full, true, String(event))
		assert.ok(result.jobs.includes('cloud'), String(event))
		assert.deepEqual(result.pages.web, ['/', '/services'], String(event))
	}
	assert.equal(plan([], 'workflow_dispatch').outputs.full, true)
	assert.ok(plan([], 'workflow_dispatch').jobs.includes('qa'))
})

test('page mapping returns only changed routes and all routes for shared files', () => {
	assert.deepEqual(plan(['apps/web/app/services.html']).outputs.pages, ['/services'])
	assert.deepEqual(plan(['apps/web/app/services.html']).pages.web, ['/services'])
	assert.equal(plan(['apps/web/app/services.html']).jobs.includes('pages'), true)
	assert.deepEqual(plan(['apps/web/app/services.html', 'apps/web/app/index.html']).outputs.pages, ['/', '/services'])
	for (const path of ['apps/web/app/layout.html', 'apps/web/app/css/site.css']) {
		assert.deepEqual(plan([path]).outputs.pages, ['/', '/services'], path)
	}
	const ignored = plan(['apps/web/docs/seo.md'])
	assert.deepEqual(ignored.outputs.pages, [])
	assert.equal(ignored.jobs.includes('pages'), false)
	const outside = plan(['apps/app/a.ts'])
	assert.deepEqual(outside.outputs.pages, [])
	assert.equal(outside.jobs.includes('pages'), false)
})

test('message mapping reports changed catalogues and selects the message job', () => {
	const changed = plan(['apps/app/messages/en-GB/match.json'])
	assert.deepEqual(changed.outputs.messages, [
		{ file: 'apps/app/messages/en-GB/match.json', locale: 'en-GB', namespace: 'match', prefix: 'apps/app/messages/' },
	])
	assert.ok(changed.jobs.includes('messages'))
	const glossary = plan(['apps/web/messages/glossary.json'])
	assert.deepEqual(glossary.outputs.messages, [
		{ file: 'apps/web/messages/glossary.json', locale: null, namespace: null, prefix: 'apps/web/messages/' },
	])
	const none = plan(['packages/other/a.ts'])
	assert.deepEqual(none.outputs.messages, [])
	assert.equal(none.jobs.includes('messages'), false)
	assert.deepEqual(plan(['apps/app/messages/en-GB/lock.json'], 'push').outputs.messages, [])
})

test('a job tree follows manifest dependencies only, not import readers', () => {
	for (const [path, expected] of [
		['apps/web/app/x.html', true],
		['packages/forms/a.ts', true],
		['packages/other/a.ts', false],
		['apps/app/a.ts', false],
	]) {
		const result = plan([path])
		assert.equal(result.jobs.includes('qa'), expected, path)
	}
	assert.equal(plan([], 'workflow_dispatch').jobs.includes('qa'), true)
	assert.equal(plan(['apps/web/app/x.html'], 'push').jobs.includes('qa'), true)
	assert.equal(plan([], 'push').jobs.includes('qa'), false)
})

test('the map outputs render booleans, arrays, pages and messages', () => {
	const result = plan(['apps/app/messages/en-GB/app.json'])
	assert.equal(result.outputs.full, false)
	assert.deepEqual(result.outputs.messages, [
		{ file: 'apps/app/messages/en-GB/app.json', locale: 'en-GB', namespace: 'app', prefix: 'apps/app/messages/' },
	])
	assert.equal(result.outputs.workspaces.includes('tools-shell'), true)
	assert.equal(result.outputs.typecheck, true)
})

test('changed paths read pull requests from the merge base and pushes from before and after', () => {
	for (const [event, payload, range] of [
		['pull_request', pr, `${sha('a')}...${sha('b')}`],
		['push', { before: sha('a'), after: sha('b') }, `${sha('a')}..${sha('b')}`],
	]) {
		const paths = changedPaths(event, payload, (args) => {
			assert.deepEqual(args, ['diff', '--name-only', '-z', '--no-renames', range, '--'])
			return 'apps/app/a b.ts\0docs/x\ny.md\0'
		})
		assert.deepEqual(paths, ['apps/app/a b.ts', 'docs/x\ny.md'])
	}
})

test('missing or zero shas and other events give no paths', () => {
	for (const event of ['schedule', 'workflow_dispatch', undefined]) {
		assert.equal(changedPaths(event, pr, () => assert.fail('git must not run')), null)
	}
	assert.equal(changedPaths('pull_request', {}, () => 'x'), null)
	assert.equal(changedPaths('push', { before: '0'.repeat(40), after: sha('b') }, () => 'x'), null)
	assert.equal(changedPaths('push', { before: sha('a'), after: sha('b') }, () => { throw new Error('bad') }), null)
	assert.deepEqual(changedPaths('push', { before: sha('a'), after: sha('b') }, () => ''), [])
})

test('readOwners reads workspace manifests and extra graph edges', async () => {
	const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
	const { tmpdir } = await import('node:os')
	const { join } = await import('node:path')
	const dir = mkdtempSync(join(tmpdir(), 'ci-plan-owners-'))
	try {
		writeFileSync(join(dir, 'package.json'), JSON.stringify({ workspaces: ['apps/*', 'packages/*'] }))
		for (const [where, manifest] of [
			['apps/app/package.json', { name: '@test/app', dependencies: { '@test/lib': '*' }, scripts: { test: 'vitest' } }],
			['packages/lib/package.json', { name: '@test/lib', devDependencies: { '@test/reader': '*' } }],
			['packages/reader/package.json', { name: '@test/reader' }],
		]) {
			mkdirSync(join(dir, where, '..'), { recursive: true })
			writeFileSync(join(dir, where), JSON.stringify(manifest))
		}
		const read = readOwners(dir, {
			ownerKind: 'workspaces',
			extraImports: { '@test/app': ['@test/reader'] },
			extraReads: { '@test/reader': ['@test/lib'] },
		})
		assert.deepEqual(read.map((entry) => entry.id).sort(), ['@test/app', '@test/lib', '@test/reader'])
		const app = read.find((entry) => entry.id === '@test/app')
		assert.deepEqual(app.imports.sort(), ['@test/lib', '@test/reader'])
		assert.deepEqual(app.deps, ['@test/lib'])
		const reader = read.find((entry) => entry.id === '@test/reader')
		assert.deepEqual(reader.reads, ['@test/lib'])
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})
