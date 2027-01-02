#!/usr/bin/env node
/**
 * The idea to done flow, shared by every Lucasia repository (CS-23 to CS-30 of
 * the change standard in luca-sia/lucaversia).
 *
 *   check   one pull request: ticket, branch, ready, auto merge, tags, no new copy
 *   closed  after a pull request closes: remove its branches
 *   sweep   nightly: remove branches that hold nothing, list the ones without a pull request
 *   tags    after a merge: give every changed component its next semver tag
 *
 * A caller describes itself in .github/flow.json. Nothing blocks until the
 * repository variable FLOW_ENFORCE is on, or holds a UTC time, which blocks
 * only the pull requests opened from then on.
 */
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const TICKET = /^(LV-\d+)\b/
const TAG_PREFIXES = ['app:', 'area:', 'comp:', 'ver:']
const LEVELS = ['patch', 'minor', 'major']
const MAX_LABEL = 50
const STRAY_DAYS = 3
// Branches that live on purpose. A caller adds its own with keepBranches.
const KEEP = ['main', 'master', 'develop', 'dev', 'live', 'staging', 'production', 'gh-pages', 'release/*', 'archive/*']
// Third party bots open their own pull requests and have no ticket. Our own bots follow the flow.
const EXEMPT = new Set(['dependabot[bot]', 'renovate[bot]'])
const TRANSFER = '-transfer'
const MAX_TRANSFERS = 100

export function loadConfig(path = '.github/flow.json') {
	return withDefaults(existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {})
}

export function withDefaults(config) {
	return {
		defaultApp: 'ls-app',
		apps: [],
		components: ['apps', 'packages'],
		modulesFile: null,
		baselines: {},
		queueLabels: [],
		exemptBranches: [],
		warnOnly: [],
		...config,
		keepBranches: [...KEEP, ...(config.keepBranches ?? [])],
	}
}

/** Component id to its path prefixes, from a modules file or from the folders. */
export function componentsOf(paths, config, modules = null) {
	const found = new Map()
	if (modules) {
		for (const file of paths) {
			const hits = modules.modules.filter((m) => m.paths.some((p) => (p.endsWith('/') ? file.startsWith(p) : file === p)))
			for (const id of hits.length ? hits.map((m) => m.id) : [modules.hostModule].filter(Boolean)) add(found, id, file)
		}
		return found
	}
	for (const file of paths) {
		const [root, name, rest] = file.split('/')
		if (rest !== undefined && config.components.includes(root)) add(found, name, file)
	}
	return found
}

function add(map, key, value) {
	map.set(key, [...(map.get(key) ?? []), value])
}

export function areaOf(path) {
	if (/\.sql$|(^|\/)(migrations|sql)\/|^packages\/db\//.test(path)) return 'db'
	if (/^(\.github|scripts|config\/ci[^/]*)\//.test(path)) return 'ci'
	if (/\.mdx?$|^docs\//.test(path)) return 'docs'
	if (/(^|\/)(module-ai[^/]*|module-agents|llm-[^/]*)\//.test(path)) return 'ai'
	if (/\.(tsx|jsx|css|scss|html|svg|vue)$|^apps\/(web|mobile)\//.test(path)) return 'fe'
	return 'be'
}

export function appOf(path, config) {
	return config.apps.find((a) => path.startsWith(a.prefix))?.app ?? config.defaultApp
}

export function bump(version, level) {
	const [major, minor, patch] = version.split('.').map(Number)
	if (level === 'major') return `${major + 1}.0.0`
	if (level === 'minor') return `${major}.${minor + 1}.0`
	return `${major}.${minor}.${patch + 1}`
}

export function levelOf(labels) {
	return LEVELS.findLast((l) => labels.includes(`semver:${l}`)) ?? 'patch'
}

/** The highest <component>-vX.Y.Z of a list of tag names, or null. */
export function latestVersion(component, tags) {
	const prefix = `${component}-v`
	const versions = tags
		.filter((t) => t.startsWith(prefix) && /^\d+\.\d+\.\d+$/.test(t.slice(prefix.length)))
		.map((t) => t.slice(prefix.length).split('.').map(Number))
		.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2])
	return versions.length ? versions.at(-1).join('.') : null
}

export function nextVersion(component, tags, level, config) {
	const latest = latestVersion(component, tags)
	return latest ? bump(latest, level) : (config.baselines[component] ?? '0.1.0')
}

export function tagLabels(paths, { config, modules, tags, labels }) {
	const out = new Set()
	for (const path of paths) {
		out.add(`app:${appOf(path, config)}`)
		out.add(`area:${areaOf(path)}`)
	}
	for (const component of componentsOf(paths, config, modules).keys()) {
		out.add(`comp:${component}`)
		out.add(`ver:${component}@${nextVersion(component, tags, levelOf(labels), config)}`)
	}
	return [...out].filter((l) => l.length <= MAX_LABEL).sort()
}

const SOURCE = /\.(m?[jt]sx?|c?js|s?css|sql|sh|py|rs|go)$/
const NOT_OURS = /(^|\/)(tests?|__tests__|fixtures|migrations|dist|generated|vendor|node_modules)\/|\.(test|spec)\.|\.min\.|\.d\.m?ts$/
const PRICE = /[£€]\s?\d/
export const COPY_LINES = 12

const isChecked = (path) => SOURCE.test(path) && !NOT_OURS.test(path)
const meaningful = (line) => !/^(import\b|export \* |\/\/|\/\*|\*|--|#)/.test(line) && /[A-Za-z0-9]{2}/.test(line)

/** The lines that carry meaning, each with its place in the file. */
function significant(text) {
	return text
		.split('\n')
		.map((line, i) => ({ text: line.trim(), line: i + 1 }))
		.filter((l) => meaningful(l.text))
}

/** The line numbers a patch adds. */
export function addedLines(patch = '') {
	const added = new Set()
	let at = 0
	for (const line of patch.split('\n')) {
		const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(line)
		if (hunk) at = Number(hunk[1])
		else if (line.startsWith('+')) added.add(at++)
		else if (!line.startsWith('-') && !line.startsWith('\\')) at++
	}
	return added
}

/**
 * New copies only (CS-31): a run of added lines that the repository already
 * holds somewhere else, and a price written into code. Copies that were there
 * before the pull request never fail it.
 */
export function newCopies(changed, sources) {
	const seen = new Map()
	const windows = (rows) =>
		rows.slice(0, Math.max(0, rows.length - COPY_LINES + 1)).map((_, i) => rows.slice(i, i + COPY_LINES))
	const key = (window) => window.map((l) => l.text).join('\n')
	for (const [path, text] of sources) {
		if (!isChecked(path)) continue
		for (const window of windows(significant(text))) {
			const k = key(window)
			seen.set(k, [...(seen.get(k) ?? []), { path, line: window[0].line, end: window.at(-1).line }])
		}
	}
	const found = []
	for (const { filename, patch } of changed) {
		if (!isChecked(filename) || !sources.has(filename)) continue
		const added = addedLines(patch)
		const rows = significant(sources.get(filename))
		const price = rows.find((r) => added.has(r.line) && PRICE.test(r.text))
		if (price) found.push(`${filename}:${price.line} writes a price into code. Prices live in the database (CS-31).`)
		for (const window of windows(rows)) {
			if (!window.every((l) => added.has(l.line))) continue
			const start = window[0].line
			const other = seen.get(key(window)).find((o) => o.path !== filename || o.end < start || o.line > window.at(-1).line)
			if (other) {
				found.push(`${filename}:${start} is a new copy of ${other.path}:${other.line}. Make it one shared package (CS-31).`)
				break
			}
		}
	}
	return found
}

const matches = (branch, patterns) => patterns.some((k) => (k.endsWith('*') ? branch.startsWith(k.slice(0, -1)) : branch === k))

/** Third party bots, and the caller's own generated branches such as translations. A fork cannot claim one. */
export function isExempt(pr, config) {
	if (EXEMPT.has(pr.user?.login)) return true
	const own = !pr.head.repo || pr.head.repo.full_name === pr.base?.repo?.full_name
	return own && matches(pr.head.ref, config?.exemptBranches ?? [])
}

export function isKept(branch, config) {
	return matches(branch, config.keepBranches)
}

/** Every step of the flow this pull request has not taken. */
export function flowProblems(pr, config) {
	if (isExempt(pr, config)) return []
	const labels = pr.labels.map((l) => l.name)
	const problems = []
	const ticket = TICKET.exec(pr.title)?.[1]
	if (!ticket) problems.push('The title does not start with its ticket, for example "LV-123 Fix the thing" (CS-24).')
	else if (!new RegExp(`(^|[^A-Za-z0-9])${ticket}([^0-9]|$)`, 'i').test(pr.head.ref)) {
		problems.push(`The branch ${JSON.stringify(pr.head.ref)} does not name ${ticket} (CS-25).`)
	}
	if (ticket && !new RegExp(`\\b(close[sd]?|fix(e[sd])?|resolve[sd]?)\\s+${ticket}\\b|##\\s*Ticket[^#]*\\b${ticket}\\b`, 'i').test(pr.body ?? '')) {
		problems.push(`The description does not say "Closes ${ticket}", so the merge would not move the ticket to done (CS-28).`)
	}
	if (pr.draft) problems.push('The pull request is a draft. Mark it ready (CS-26).')
	if (labels.includes('do-not-merge')) problems.push('The pull request is held by do-not-merge (CS-26).')
	else if (!pr.auto_merge && !config.queueLabels.some((q) => labels.includes(q))) {
		problems.push('Auto merge is off. Turn it on (CS-26).')
	}
	return problems
}

// The steps a caller may keep as warnings, by the words their finding starts with.
const SOFT = { 'auto-merge': 'Auto merge is off.', closes: 'The description does not say' }
const SINCE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?Z$/

/** FLOW_ENFORCE is "on" for every pull request, or a UTC time for those opened from then on. */
export function enforces(setting, createdAt) {
	if (setting === 'on') return true
	return SINCE.test(setting ?? '') && Date.parse(createdAt) >= Date.parse(setting)
}

/** The findings that fail the check: all of them but the steps the caller only warns about. */
export function blockingProblems(problems, config) {
	const soft = config.warnOnly.map((step) => SOFT[step]).filter(Boolean)
	return problems.filter((p) => !soft.some((start) => p.startsWith(start)))
}

const RETRY_DELAYS = [500, 1000, 2000]
const DROPPED = ['fetch failed', 'other side closed', 'UND_ERR_SOCKET', 'ECONNRESET', 'ETIMEDOUT']

function dropped(error) {
	const seen = new Set()
	const walk = (value) => {
		if (!value || typeof value !== 'object' || seen.has(value)) return false
		seen.add(value)
		const text = [value.name, value.code, value.message].filter(Boolean).join(' ').toLowerCase()
		if (DROPPED.some((token) => text.includes(token.toLowerCase()))) return true
		return walk(value.cause)
	}
	return walk(error)
}

export function api({ token = process.env.GITHUB_TOKEN, repo = process.env.GITHUB_REPOSITORY, base = process.env.GITHUB_API_URL ?? 'https://api.github.com', send = fetch, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
	const call = async (method, path, body) => {
		const url = `${base}/repos/${repo}${path}`
		const headers = { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) }
		const init = { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) }
		const write = method !== 'GET' && method !== 'HEAD'
		for (let attempt = 0; ; attempt++) {
			let res
			try {
				res = await send(url, { ...init, signal: AbortSignal.timeout(30_000) })
			} catch (error) {
				if (attempt < RETRY_DELAYS.length && dropped(error)) {
					await sleep(RETRY_DELAYS[attempt])
					continue
				}
				throw error
			}
			if (!write && res.status >= 500 && res.status <= 599 && attempt < RETRY_DELAYS.length) {
				await sleep(RETRY_DELAYS[attempt])
				continue
			}
			if (res.status === 404 && method !== 'POST') return null
			if (!res.ok) throw new Error(`GitHub said ${res.status} on ${method} ${path.split('?')[0]}`)
			return res.status === 204 ? {} : res.json()
		}
	}
	const list = async (path) => {
		const rows = []
		for (let page = 1; ; page++) {
			const batch = await call('GET', `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`)
			if (!batch) return rows
			rows.push(...batch)
			if (batch.length < 100) return rows
		}
	}
	return { call, list, owner: repo.split('/')[0] }
}

const ref = (branch) => branch.split('/').map(encodeURIComponent).join('/')

async function branchSha(gh, branch) {
	const found = await gh.call('GET', `/git/ref/heads/${ref(branch)}`)
	return found?.object?.sha ?? null
}

/** Deletes a branch only while it still is at this commit, so a push made meanwhile is never lost. */
export function removeBranch(name, sha, run = git) {
	try {
		run(['push', `--force-with-lease=refs/heads/${name}:${sha}`, 'origin', `:refs/heads/${name}`])
		return true
	} catch (error) {
		console.log(`::warning::${JSON.stringify(name)} was not removed: ${String(error.message).split('\n')[0]}`)
		return false
	}
}

/**
 * A transfer branch holds unsigned work for the signer. It is spent only when
 * merging it into the pull request head would change nothing, and it was not
 * pushed to after that head was made. Main may have moved in between.
 */
export function transferSpent(head, sha, run = git) {
	try {
		run(['fetch', '--quiet', 'origin', head, sha])
		const at = (commit) => Number(run(['show', '-s', '--format=%ct', commit]))
		if (at(sha) > at(head)) return false
		return run(['merge-tree', '--write-tree', head, sha]).split('\n')[0] === run(['rev-parse', `${head}^{tree}`])
	} catch {
		return false // a conflict, or a commit that cannot be read, means it is kept
	}
}

export async function check(number, { gh, config, modules, sources = new Map() }) {
	const pr = await gh.call('GET', `/pulls/${number}`)
	if (pr.state !== 'open') return { problems: [], labels: [] }
	const problems = flowProblems(pr, config)
	if (isExempt(pr, config)) return { problems, labels: [] }
	const files = await gh.list(`/pulls/${number}/files`)
	const paths = files.map((f) => f.filename)
	// keep-copy is the one exception, for a copy the pull request explains.
	if (!pr.labels.some((l) => l.name === 'keep-copy')) problems.push(...newCopies(files, sources))
	const tags = []
	for (const component of componentsOf(paths, config, modules).keys()) {
		const refs = (await gh.call('GET', `/git/matching-refs/tags/${ref(component)}-v`)) ?? []
		tags.push(...refs.map((r) => r.ref.slice('refs/tags/'.length)))
	}
	const current = pr.labels.map((l) => l.name)
	const wanted = tagLabels(paths, { config, modules, tags, labels: current })
	try {
		for (const label of current.filter((l) => TAG_PREFIXES.some((p) => l.startsWith(p)) && !wanted.includes(l))) {
			await gh.call('DELETE', `/issues/${number}/labels/${encodeURIComponent(label)}`)
		}
		const missing = wanted.filter((l) => !current.includes(l))
		if (missing.length) await gh.call('POST', `/issues/${number}/labels`, { labels: missing })
	} catch (error) {
		// A pull request from a fork has a read only token. Its findings still count.
		console.log(`::warning::The labels could not be set: ${error.message}`)
	}
	return { problems, labels: wanted }
}

/** True when the branch is not long lived, protected or used by an open pull request. */
async function isFree(gh, branch, config) {
	if (isKept(branch, config)) return false
	const asHead = await gh.list(`/pulls?state=open&head=${encodeURIComponent(`${gh.owner}:${branch}`)}`)
	const asBase = await gh.list(`/pulls?state=open&base=${encodeURIComponent(branch)}`)
	if (asHead.length || asBase.length) return false
	return !(await gh.call('GET', `/branches/${ref(branch)}`))?.protected
}

/**
 * Removes a closed pull request's branch, merged or abandoned. GitHub keeps
 * refs/pull/N/head, so the branch can be restored from the pull request.
 */
export async function closed(pr, { gh, config, defaultBranch, remove = removeBranch, spent = transferSpent }) {
	const done = []
	const branch = pr.head.ref
	if (pr.head.repo?.full_name !== pr.base.repo.full_name || branch === defaultBranch) return done
	if (pr.labels.some((l) => l.name === 'keep-branch')) return done
	if (!(await isFree(gh, branch, config))) return done
	const earlier = await gh.list(`/pulls?state=closed&head=${encodeURIComponent(`${gh.owner}:${branch}`)}`)
	if (earlier.some((p) => p.head.sha === pr.head.sha && p.labels.some((l) => l.name === 'keep-branch'))) return done
	// A branch that moved after the close holds work the pull request never had.
	if ((await branchSha(gh, branch)) === pr.head.sha && remove(branch, pr.head.sha)) done.push(branch)
	const transfer = `${branch}${TRANSFER}`
	const unsigned = await branchSha(gh, transfer)
	if (unsigned && (await isFree(gh, transfer, config)) && spent(pr.head.sha, unsigned) && remove(transfer, unsigned)) done.push(transfer)
	return done
}

/** What local git knows of a commit: its age and whether the default branch already holds it. */
export function localCommit(sha, defaultBranch, run = git) {
	return {
		at: Number(run(['show', '-s', '--format=%ct', sha])) * 1000,
		ahead: Number(run(['rev-list', '--count', `origin/${defaultBranch}..${sha}`])),
	}
}

export async function sweep({ gh, config, defaultBranch, now = Date.now(), remove = removeBranch, commitOf = localCommit, spent = transferSpent }) {
	const removed = []
	const stray = []
	// Branches are listed first, so one pushed after the pull requests are read is left for the next night.
	const branches = await gh.list('/branches')
	const open = await gh.list('/pulls?state=open')
	const shut = await gh.list('/pulls?state=closed')
	const inUse = new Set(open.flatMap((p) => [p.head.ref, p.base.ref]))
	const kept = (p) => p.labels.some((l) => l.name === 'keep-branch')
	const headOf = (p) => `${p.head.ref}@${p.head.sha}`
	const closedAt = new Map(shut.map((p) => [headOf(p), p]))
	const keptHeads = new Set(shut.filter(kept).map(headOf))
	const lastClosed = new Map()
	for (const p of shut) if (!lastClosed.has(p.head.ref)) lastClosed.set(p.head.ref, p)
	let transfers = 0
	for (const { name, commit: { sha }, protected: locked } of branches) {
		if (name === defaultBranch || locked || inUse.has(name) || isKept(name, config)) continue
		const base = name.endsWith(TRANSFER) ? name.slice(0, -TRANSFER.length) : null
		// The unsigned copy of an open pull request is work in hand.
		if (base && inUse.has(base)) continue
		try {
			if (closedAt.has(`${name}@${sha}`)) {
				if (!keptHeads.has(`${name}@${sha}`) && remove(name, sha)) removed.push(name)
				continue
			}
			const { at, ahead } = commitOf(sha, defaultBranch)
			const age = (now - at) / 86_400_000
			// An empty transfer branch may be a session that has not pushed yet, so it is never removed for being empty.
			if (base) {
				const pull = lastClosed.get(base)
				if (pull && !kept(pull) && transfers++ < MAX_TRANSFERS && spent(pull.head.sha, sha)) {
					if (remove(name, sha)) removed.push(name)
					continue
				}
			} else if (ahead === 0 && age > 1) {
				if (remove(name, sha)) removed.push(name)
				continue
			}
			if (age > STRAY_DAYS) stray.push(name)
		} catch (error) {
			console.log(`::warning::${JSON.stringify(name)} was not looked at: ${String(error.message).split('\n')[0]}`)
		}
	}
	return { removed, stray }
}

function git(args) {
	return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim()
}

/** One annotated tag per component that changed since its last one. */
export async function releaseTags({ gh, config, run = git, push = true }) {
	if (run(['rev-parse', '--is-shallow-repository']) === 'true') throw new Error('Version tags need the full history (fetch-depth 0).')
	// A module map can span folders, so such a repository releases its modules itself.
	if (config.modulesFile) return []
	const tags = run(['tag', '--list']).split('\n').filter(Boolean)
	const all = run(['ls-files']).split('\n').filter(Boolean)
	const made = []
	for (const component of componentsOf(all, config).keys()) {
		const latest = latestVersion(component, tags)
		let level = 'patch'
		if (latest) {
			const range = `${component}-v${latest}..HEAD`
			const paths = config.components.map((root) => `${root}/${component}`)
			const subjects = run(['log', '--format=%s', range, '--', ...paths]).split('\n').filter(Boolean)
			if (!subjects.length) continue
			const labels = []
			for (const subject of subjects) {
				const number = /\(#(\d+)\)$/.exec(subject)?.[1]
				if (number) labels.push(...((await gh.call('GET', `/issues/${number}`))?.labels ?? []).map((l) => l.name))
			}
			level = levelOf(labels)
		}
		const name = `${component}-v${nextVersion(component, tags, level, config)}`
		run(['-c', 'user.name=github-actions[bot]', '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com', 'tag', '-a', name, '-m', name])
		made.push(name)
	}
	if (push && made.length) run(['push', 'origin', ...made.map((t) => `refs/tags/${t}`)])
	return made
}

function readSources() {
	const sources = new Map()
	for (const path of git(['ls-files', '-z']).split('\0')) {
		if (path && isChecked(path) && lstatSync(path, { throwIfNoEntry: false })?.isFile()) sources.set(path, readFileSync(path, 'utf8'))
	}
	return sources
}

function report(lines) {
	const text = lines.join('\n')
	console.log(text)
	if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`)
}

/** A pull request is judged by the settings of its base, never by the ones it brings. */
export async function fileAt(gh, path, sha) {
	const file = await gh.call('GET', `/contents/${path}?ref=${sha}`)
	return file ? JSON.parse(Buffer.from(file.content, 'base64').toString('utf8')) : null
}

export async function main([command] = process.argv.slice(2), env = process.env) {
	const gh = api()
	const event = env.GITHUB_EVENT_PATH ? JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')) : {}
	const enforce = env.FLOW_ENFORCE === 'on'
	if (command === 'check') {
		const enforceThis = enforces(env.FLOW_ENFORCE, event.pull_request?.created_at)
		try {
			const base = event.pull_request.base.sha
			const config = withDefaults((await fileAt(gh, '.github/flow.json', base)) ?? {})
			const modules = config.modulesFile ? await fileAt(gh, config.modulesFile, base) : null
			const { problems, labels } = await check(event.pull_request.number, { gh, config, modules, sources: readSources() })
			report([`Flow tags: ${labels.join(', ') || 'none'}`, ...(problems.length ? problems.map((p) => `- ${p}`) : ['Flow: every step taken.'])])
			const blocked = enforceThis && blockingProblems(problems, config).length > 0
			if (problems.length && !blocked) console.log('::warning::Flow steps are missing. They do not block this pull request.')
			return blocked ? 1 : 0
		} catch (error) {
			if (enforceThis) throw error
			console.log(`::warning::The flow check could not run: ${error.message}`)
			return 0
		}
	}
	const config = loadConfig()
	const defaultBranch = (await gh.call('GET', '')).default_branch
	if (command === 'closed') {
		const done = await closed(event.pull_request, { gh, config, defaultBranch })
		report([`Branches removed: ${done.join(', ') || 'none'}`])
		return 0
	}
	if (command === 'sweep') {
		const { removed, stray } = await sweep({ gh, config, defaultBranch })
		report([`Branches removed: ${removed.join(', ') || 'none'}`, `Branches with no pull request after ${STRAY_DAYS} days (CS-28): ${stray.join(', ') || 'none'}`])
		return stray.length && enforce ? 1 : 0
	}
	if (command === 'tags') {
		report([`Version tags: ${(await releaseTags({ gh, config })).join(', ') || 'none'}`])
		return 0
	}
	console.error('usage: flow/run.mjs check|closed|sweep|tags')
	return 2
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	process.exit(await main())
}
