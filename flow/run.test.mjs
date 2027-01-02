import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { addedLines, api, areaOf, bump, check, closed, componentsOf, flowProblems, latestVersion, loadConfig, newCopies, nextVersion, releaseTags, removeBranch, sweep, tagLabels, isExempt, transferSpent, withDefaults, blockingProblems, enforces } from './run.mjs'

const config = { ...loadConfig('/nonexistent'), apps: [{ prefix: 'apps/web/', app: 'ls-mk' }], queueLabels: ['merge-train'] }
const pr = (over = {}) => ({
	title: 'LV-12 Fix it',
	body: 'Closes LV-12',
	draft: false,
	auto_merge: {},
	user: { type: 'User' },
	labels: [],
	head: { ref: 'LV-12-fix-it', sha: 'h', repo: { full_name: 'o/r' } },
	base: { repo: { full_name: 'o/r' } },
	...over,
})

/** A GitHub stand-in: answers by path, remembers the writes. */
function fake({ lists = {}, calls = {} } = {}) {
	const writes = []
	return {
		writes,
		owner: 'o',
		list: async (path) => lists[path] ?? [],
		call: async (method, path, body) => {
			if (method !== 'GET') {
				writes.push([method, path, body])
				return {}
			}
			return calls[path] ?? null
		},
	}
}

test('a pull request that took every step has no problems', () => {
	assert.deepEqual(flowProblems(pr(), config), [])
	assert.deepEqual(flowProblems(pr({ auto_merge: null, labels: [{ name: 'merge-train' }] }), config), [])
})

test('each missed step is named', () => {
	assert.equal(flowProblems(pr({ title: 'Fix it' }), config).length, 1)
	assert.match(flowProblems(pr({ body: 'Closes LV-120' }), config)[0], /Closes LV-12/)
	assert.deepEqual(flowProblems(pr({ body: '## Ticket\nLV-12' }), config), [])
	assert.equal(flowProblems(pr({ head: { ref: 'LV-123-other' } }), config).length, 1)
	assert.equal(flowProblems(pr({ draft: true, auto_merge: null }), config).length, 2)
	assert.match(flowProblems(pr({ labels: [{ name: 'do-not-merge' }] }), config)[0], /held/)
})

test('only third party bots skip the flow', () => {
	assert.deepEqual(flowProblems(pr({ title: 'bump x', user: { login: 'dependabot[bot]', type: 'Bot' } }), config), [])
	assert.equal(flowProblems(pr({ draft: true, user: { login: 'lucasia-runner[bot]', type: 'Bot' } }), config).length, 1)
})

test('areas, components and versions', () => {
	assert.equal(areaOf('packages/db/migrations/1.sql'), 'db')
	assert.equal(areaOf('apps/app/src/page.tsx'), 'fe')
	assert.equal(areaOf('apps/app/src/server.ts'), 'be')
	assert.equal(areaOf('packages/module-ai-school/src/x.ts'), 'ai')
	assert.deepEqual([...componentsOf(['apps/web/a.js', 'apps/README.md', 'README.md'], config).keys()], ['web'])
	const modules = { hostModule: 'host', modules: [{ id: 'ui', paths: ['packages/ui/'] }, { id: 'host', paths: [] }] }
	assert.deepEqual([...componentsOf(['packages/ui/a.ts', 'docs/a.md'], config, modules).keys()], ['ui', 'host'])
	assert.equal(latestVersion('app', ['app-v1.2.0', 'app-v1.10.0', 'app-vx', 'web-v9.0.0']), '1.10.0')
	assert.equal(bump('1.2.3', 'minor'), '1.3.0')
	assert.equal(nextVersion('app', [], 'patch', { baselines: { app: '1.0.9' } }), '1.0.9')
})

test('tags show app, area, component and version', () => {
	assert.deepEqual(tagLabels(['apps/web/app/index.html'], { config, modules: null, tags: ['web-v1.12.36'], labels: ['semver:minor'] }), [
		'app:ls-mk',
		'area:fe',
		'comp:web',
		'ver:web@1.13.0',
	])
})

/** Records what would be deleted, with the commit the delete is pinned to. */
function remover() {
	const gone = []
	return { gone, remove: (name, sha) => (gone.push(`${name}@${sha}`), true) }
}
const refs = (branch, transfer) => ({
	'/git/ref/heads/LV-12-fix-it': branch && { object: { sha: branch } },
	'/git/ref/heads/LV-12-fix-it-transfer': transfer && { object: { sha: transfer } },
})
const spent = (head, sha) => sha === 'signed'

test('a closed pull request loses its branch and a transfer branch it already carries', async () => {
	const { gone, remove } = remover()
	const gh = fake({ calls: refs('h', 'signed') })
	assert.deepEqual(await closed(pr({ number: 5 }), { gh, config, defaultBranch: 'main', remove, spent }), ['LV-12-fix-it', 'LV-12-fix-it-transfer'])
	assert.deepEqual(gone, ['LV-12-fix-it@h', 'LV-12-fix-it-transfer@signed'])
})

test('work the pull request never had stays', async () => {
	const { gone, remove } = remover()
	const gh = fake({ calls: refs('newer', 'unsigned') })
	assert.deepEqual(await closed(pr({ number: 5 }), { gh, config, defaultBranch: 'main', remove, spent }), [])
	assert.deepEqual(gone, [])
})

test('long lived, stacked, protected, forked and keep-branch branches are left alone', async () => {
	const { gone, remove } = remover()
	const run = (over, gh = fake({ calls: refs('h') })) => closed(pr(over), { gh, config, defaultBranch: 'main', remove })
	await run({}, fake({ calls: refs('h'), lists: { '/pulls?state=open&base=LV-12-fix-it': [{}] } }))
	await run({}, fake({ calls: { ...refs('h'), '/branches/LV-12-fix-it': { protected: true } } }))
	await run({ head: { ref: 'develop', sha: 'h', repo: { full_name: 'o/r' } } })
	await run({ labels: [{ name: 'keep-branch' }] })
	await run({ head: { ref: 'x', sha: 'h', repo: { full_name: 'f/r' } } })
	assert.deepEqual(gone, [])
})

test('a delete is pinned to the commit that was judged', () => {
	const ran = []
	assert.equal(removeBranch('a', 'h', (args) => ran.push(args)), true)
	assert.deepEqual(ran[0], ['push', '--force-with-lease=refs/heads/a:h', 'origin', ':refs/heads/a'])
	assert.equal(removeBranch('a', 'h', () => { throw new Error('stale info') }), false)
})

test('the sweep removes only branches that hold nothing', async () => {
	const branch = (name, sha) => ({ name, commit: { sha }, protected: false })
	const closedPull = (number, head, sha) => ({ number, head: { ref: head, sha }, labels: [] })
	const gh = fake({
		lists: {
			'/branches': ['main', 'open', 'spent', 'empty', 'stray', 'archive/x', 'new-transfer', 'LV-12-fix-it-transfer'].map((n) => branch(n, n === 'spent' ? 's' : n)),
			'/pulls?state=open': [{ head: { ref: 'open' }, base: { ref: 'main' } }],
			'/pulls?state=closed': [closedPull(4, 'spent', 's'), closedPull(5, 'LV-12-fix-it', 'h')],
		},
	})
	const commitOf = (sha) => ({ at: Date.parse('2026-01-01'), ahead: ['empty', 'archive/x', 'new-transfer'].includes(sha) ? 0 : 2 })
	const { remove } = remover()
	const result = await sweep({ gh, config, defaultBranch: 'main', now: Date.parse('2026-02-01'), remove, commitOf, spent: () => true })
	assert.deepEqual(result, { removed: ['spent', 'empty', 'LV-12-fix-it-transfer'], stray: ['stray', 'new-transfer'] })
})

test('only a changed component gets its next tag', async () => {
	const ran = []
	const run = (args) => {
		ran.push(args)
		if (args[0] === 'rev-parse') return 'false'
		if (args[0] === 'tag' && args[1] === '--list') return 'app-v1.0.9\nweb-v1.0.0'
		if (args[0] === 'ls-files') return 'apps/app/a.ts\napps/web/b.js\npackages/core/c.ts'
		if (args[0] === 'log') return args[2].startsWith('app-') ? 'LV-1 Thing (#7)' : ''
		return ''
	}
	const gh = fake({ calls: { '/issues/7': { labels: [{ name: 'semver:minor' }] } } })
	assert.deepEqual(await releaseTags({ gh, config, run }), ['app-v1.1.0', 'core-v0.1.0'])
	assert.deepEqual(ran.at(-1), ['push', 'origin', 'refs/tags/app-v1.1.0', 'refs/tags/core-v0.1.0'])
})

test('a patch names the lines it adds', () => {
	assert.deepEqual([...addedLines('@@ -1,2 +1,3 @@\n a\n+b\n-c\n+d')], [2, 3])
})

test('only a new copy or a new price in code fails', () => {
	const block = Array.from({ length: 12 }, (_, i) => `const value${i} = read(${i})`).join('\n')
	const patch = `@@ -0,0 +1,12 @@\n${block.replace(/^/gm, '+')}`
	const sources = new Map([['packages/a/x.ts', block], ['packages/b/y.ts', block]])
	assert.match(newCopies([{ filename: 'packages/b/y.ts', patch }], sources)[0], /new copy of packages\/a\/x\.ts:1/)
	assert.deepEqual(newCopies([{ filename: 'packages/b/y.ts', patch: '@@ -1 +1 @@\n a' }], sources), [])
	assert.deepEqual(newCopies([{ filename: 'packages/b/y.ts', patch }], new Map([['packages/b/y.ts', block]])), [])
	const priced = new Map([['apps/app/p.ts', "const price = '£10'"]])
	assert.match(newCopies([{ filename: 'apps/app/p.ts', patch: "@@ -0,0 +1 @@\n+const price = '£10'" }], priced)[0], /price/)
	assert.deepEqual(newCopies([{ filename: 'apps/app/p.test.ts', patch: "@@ -0,0 +1 @@\n+x = '£10'" }], new Map([['apps/app/p.test.ts', "x = '£10'"]])), [])
})

test('a transfer is spent when the signed head holds all of it, even after main moved', () => {
	const dir = mkdtempSync(join(tmpdir(), 'flow-'))
	const run = (args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@x', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim()
	const commit = (file, text) => (writeFileSync(join(dir, file), text), run(['add', file]), run(['commit', '-qm', file]), run(['rev-parse', 'HEAD']))
	run(['init', '-q', '-b', 'main'])
	run(['remote', 'add', 'origin', dir])
	commit('a', '1')
	run(['checkout', '-qb', 'transfer'])
	const transfer = commit('b', '2')
	run(['checkout', '-q', 'main'])
	commit('c', '3')
	run(['checkout', '-qb', 'real'])
	run(['merge', '-q', '--squash', 'transfer'])
	run(['commit', '-qm', 'signed'])
	const head = run(['rev-parse', 'HEAD'])
	assert.equal(transferSpent(head, transfer, run), true)
	run(['checkout', '-q', 'transfer'])
	assert.equal(transferSpent(head, commit('d', '4'), run), false)
	rmSync(dir, { recursive: true, force: true })
})

test('our own generated branches need no ticket, a fork cannot claim one', () => {
	const rules = withDefaults({ exemptBranches: ['bot/translations-*'] })
	const at = (repo) => ({ user: { login: 'x' }, head: { ref: 'bot/translations-console', repo: { full_name: repo } }, base: { repo: { full_name: 'o/r' } } })
	assert.equal(isExempt(at('o/r'), rules), true)
	assert.equal(isExempt(at('f/r'), rules), false)
})

test('keep-branch on any closed pull request of that commit keeps the branch', async () => {
	const pull = (number, labels) => ({ number, head: { ref: 'x', sha: 's' }, labels })
	const gh = fake({ lists: { '/branches': [{ name: 'x', commit: { sha: 's' } }], '/pulls?state=closed': [pull(9, [{ name: 'keep-branch' }]), pull(4, [])] } })
	const { gone, remove } = remover()
	await sweep({ gh, config, defaultBranch: 'main', remove })
	assert.deepEqual(gone, [])
})

test('a kept transfer branch stays, and a fork without write access still gets its findings', async () => {
	const { gone, remove } = remover()
	const kept = withDefaults({ keepBranches: ['LV-12-fix-it-transfer'] })
	await closed(pr({ number: 5 }), { gh: fake({ calls: refs('h', 'signed') }), config: kept, defaultBranch: 'main', remove, spent })
	assert.deepEqual(gone, ['LV-12-fix-it@h'])
	const readOnly = fake({ calls: { '/pulls/5': { ...pr({ number: 5 }), state: 'open', draft: true } }, lists: { '/pulls/5/files': [{ filename: 'apps/x/a.ts' }] } })
	const call = readOnly.call
	readOnly.call = (method, ...rest) => (method === 'GET' ? call(method, ...rest) : Promise.reject(new Error('403')))
	const { problems } = await check(5, { gh: readOnly, config })
	assert.ok(problems.some((p) => p.includes('draft')))
})

test('a time blocks only the pull requests opened from then on', () => {
	const since = '2026-12-31T14:00:00Z'
	assert.equal(enforces(since, '2026-12-31T13:59:59Z'), false)
	assert.equal(enforces(since, '2026-12-31T14:00:00Z'), true)
	assert.equal(enforces('on', '2020-01-01T00:00:00Z'), true)
	for (const off of [undefined, '', 'off', 'yes', '2026-12-31']) assert.equal(enforces(off, '2030-01-01T00:00:00Z'), false)
})

test('a step a caller only warns about never fails the check', () => {
	const found = flowProblems(pr({ auto_merge: null, body: '', draft: true }), withDefaults({}))
	assert.equal(found.length, 3)
	const left = blockingProblems(found, withDefaults({ warnOnly: ['auto-merge', 'closes'] }))
	assert.equal(left.length, 1)
	assert.match(left[0], /draft/)
	assert.deepEqual(blockingProblems(found, withDefaults({})), found)
})

const answer = (status, body = {}) => ({ status, ok: status >= 200 && status < 300, json: async () => body })

test('a dropped connection is retried with backoff, then succeeds', async () => {
	for (const failure of [
		() => new Error('fetch failed'),
		() => new Error('other side closed'),
		() => Object.assign(new Error('socket'), { code: 'UND_ERR_SOCKET' }),
		() => Object.assign(new Error('reset'), { code: 'ECONNRESET' }),
		() => Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }),
		() => new Error('fetch failed', { cause: { code: 'UND_ERR_SOCKET', message: 'other side closed' } }),
	]) {
		let attempts = 0
		const sleeps = []
		const gh = api({
			repo: 'o/r',
			token: 't',
			send: async () => {
				if (attempts++ < 2) throw failure()
				return answer(200, { ok: true })
			},
			sleep: async (ms) => sleeps.push(ms),
		})
		assert.deepEqual(await gh.call('GET', '/pulls/1'), { ok: true })
		assert.equal(attempts, 3)
		assert.deepEqual(sleeps, [500, 1000])
	}
})

test('a GET is retried on 5xx up to three times, with 500 ms, 1 s and 2 s backoff', async () => {
	let attempts = 0
	const sleeps = []
	const gh = api({
		repo: 'o/r',
		token: 't',
		send: async () => {
			attempts++
			return answer(attempts < 4 ? 503 : 200, { ok: true })
		},
		sleep: async (ms) => sleeps.push(ms),
	})
	assert.deepEqual(await gh.call('GET', '/pulls/1'), { ok: true })
	assert.equal(attempts, 4)
	assert.deepEqual(sleeps, [500, 1000, 2000])
})

test('a GET that stays failed fails as before after three retries', async () => {
	let attempts = 0
	const sleeps = []
	const gh = api({
		repo: 'o/r',
		token: 't',
		send: async () => {
			attempts++
			return answer(502)
		},
		sleep: async (ms) => sleeps.push(ms),
	})
	await assert.rejects(() => gh.call('GET', '/pulls/1?x=1'), /GitHub said 502 on GET \/pulls\/1$/)
	assert.equal(attempts, 4)
	assert.deepEqual(sleeps, [500, 1000, 2000])
})

test('4xx is never retried', async () => {
	let attempts = 0
	const sleeps = []
	const gh = api({
		repo: 'o/r',
		token: 't',
		send: async () => {
			attempts++
			return answer(403)
		},
		sleep: async (ms) => sleeps.push(ms),
	})
	await assert.rejects(() => gh.call('GET', '/pulls/1'), /GitHub said 403 on GET \/pulls\/1$/)
	assert.equal(attempts, 1)
	assert.deepEqual(sleeps, [])

	let notFound = 0
	const missing = api({
		repo: 'o/r',
		token: 't',
		send: async () => {
			notFound++
			return answer(404)
		},
		sleep: async () => {},
	})
	assert.equal(await missing.call('GET', '/contents/x'), null)
	assert.equal(notFound, 1)
})

test('a write that got a response is never retried', async () => {
	for (const [method, status] of [['POST', 500], ['POST', 503], ['DELETE', 502], ['PATCH', 500]]) {
		let attempts = 0
		const sleeps = []
		const gh = api({
			repo: 'o/r',
			token: 't',
			send: async () => {
				attempts++
				return answer(status)
			},
			sleep: async (ms) => sleeps.push(ms),
		})
		await assert.rejects(() => gh.call(method, '/issues/1/labels', { labels: ['x'] }), new RegExp(`GitHub said ${status} on ${method}`))
		assert.equal(attempts, 1)
		assert.deepEqual(sleeps, [])
	}
})

test('a write with no response at all is retried', async () => {
	let attempts = 0
	const sleeps = []
	const gh = api({
		repo: 'o/r',
		token: 't',
		send: async () => {
			if (attempts++ === 0) throw Object.assign(new Error('reset'), { code: 'ECONNRESET' })
			return answer(201, { ok: true })
		},
		sleep: async (ms) => sleeps.push(ms),
	})
	assert.deepEqual(await gh.call('POST', '/issues/1/labels', { labels: ['x'] }), { ok: true })
	assert.equal(attempts, 2)
	assert.deepEqual(sleeps, [500])
})

test('an error that is not a dropped connection is not retried', async () => {
	let attempts = 0
	const sleeps = []
	const gh = api({
		repo: 'o/r',
		token: 't',
		send: async () => {
			attempts++
			throw new Error('something else')
		},
		sleep: async (ms) => sleeps.push(ms),
	})
	await assert.rejects(() => gh.call('GET', '/pulls/1'), /something else/)
	assert.equal(attempts, 1)
	assert.deepEqual(sleeps, [])
})
