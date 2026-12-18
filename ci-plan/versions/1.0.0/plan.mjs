import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, posix } from 'node:path'

const escape = (text) => text.replace(/[.+?^${}()|[\]\\]/g, '\\$&')

export function matchPattern(pattern, path) {
	if (pattern.endsWith('/')) return path.startsWith(pattern)
	if (!pattern.includes('*')) return path === pattern
	const source = pattern
		.split('**')
		.map((part) => part.split('*').map(escape).join('[^/]*'))
		.join('.*')
	return new RegExp(`^${source}$`).test(path)
}

function manifestDependencyIds(manifest, ids) {
	const names = new Set([
		...Object.keys(manifest.dependencies ?? {}),
		...Object.keys(manifest.devDependencies ?? {}),
		...Object.keys(manifest.peerDependencies ?? {}),
		...Object.keys(manifest.optionalDependencies ?? {}),
	])
	return [...names].filter((name) => ids.has(name))
}

function readWorkspaceOwners(root, map) {
	const rootManifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
	const dirs = []
	for (const pattern of rootManifest.workspaces ?? []) {
		if (!pattern.endsWith('/*')) throw new Error(`Unsupported workspace pattern: ${pattern}`)
		const parent = pattern.slice(0, -2)
		for (const entry of readdirSync(join(root, parent), { withFileTypes: true })) {
			const dir = `${parent}/${entry.name}`
			if (entry.isDirectory() && existsSync(join(root, dir, 'package.json'))) dirs.push(dir)
		}
	}
	const manifests = dirs.map((dir) => ({ dir, manifest: JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8')) }))
	const ids = new Set(manifests.map(({ manifest }) => manifest.name))
	return manifests.map(({ dir, manifest }) => {
		const id = manifest.name
		const deps = manifestDependencyIds(manifest, ids)
		return {
			id,
			dir,
			paths: [`${dir}/`],
			scripts: manifest.scripts ?? {},
			deps,
			imports: [...new Set([...deps, ...(map.extraImports?.[id] ?? [])])].filter((target) => ids.has(target)),
			reads: (map.extraReads?.[id] ?? []).filter((target) => ids.has(target)),
		}
	})
}

function readDirectoryOwners(root, map) {
	const dirs = []
	for (const rootSpec of map.packageRoots ?? []) {
		if (!rootSpec.endsWith('/*')) {
			if (existsSync(join(root, rootSpec, 'package.json'))) dirs.push(rootSpec)
			continue
		}
		const parent = rootSpec.slice(0, -2)
		if (!existsSync(join(root, parent))) continue
		for (const entry of readdirSync(join(root, parent), { withFileTypes: true })) {
			const dir = `${parent}/${entry.name}`
			if (entry.isDirectory() && existsSync(join(root, dir, 'package.json'))) dirs.push(dir)
		}
	}
	const uniqueDirs = [...new Set(dirs)].sort()
	const set = new Set(uniqueDirs)
	return uniqueDirs.map((dir) => {
		const manifest = JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8'))
		const linked = Object.values({ ...manifest.dependencies, ...manifest.devDependencies, ...manifest.peerDependencies, ...manifest.optionalDependencies })
			.filter((spec) => /^(file|link):/.test(spec))
			.map((spec) => posix.join(dir, spec.replace(/^(file|link):/, '')).replace(/\/$/, ''))
			.filter((target) => set.has(target))
		return {
			id: dir,
			dir,
			paths: [`${dir}/`],
			scripts: manifest.scripts ?? {},
			deps: [...new Set(linked)],
			imports: [...new Set([...linked, ...(map.imports?.[dir] ?? [])])].filter((target) => set.has(target)),
			reads: (map.reads?.[dir] ?? []).filter((target) => set.has(target)),
		}
	})
}

export function readOwners(root, map) {
	if (map.ownerKind === 'workspaces') return readWorkspaceOwners(root, map)
	if (map.ownerKind === 'directories') return readDirectoryOwners(root, map)
	throw new Error(`Unknown ownerKind: ${map.ownerKind}`)
}

export function changedPaths(
	eventName,
	event,
	git = (args) =>
		execFileSync('git', args, {
			encoding: 'utf8',
			maxBuffer: 32 * 1024 * 1024,
			stdio: ['ignore', 'pipe', 'pipe'],
		}),
) {
	if (!['pull_request', 'push'].includes(eventName)) return null
	const base = eventName === 'pull_request' ? event.pull_request?.base?.sha : event.before
	const head = eventName === 'pull_request' ? event.pull_request?.head?.sha : event.after
	if ([base, head].some((sha) => !/^[a-f0-9]{40}$/i.test(sha ?? '') || /^0+$/.test(sha))) return null
	try {
		const range = `${base}${eventName === 'pull_request' ? '...' : '..'}${head}`
		return git(['diff', '--name-only', '-z', '--no-renames', range, '--']).split('\0').filter(Boolean)
	} catch {
		return null
	}
}

function pageRoutes(map, name, paths, full) {
	const entry = map.pages?.[name] ?? { routes: {} }
	const all = Object.keys(entry.routes ?? {}).sort()
	if (full) return all
	if (!Array.isArray(paths)) return []
	const byPath = new Map()
	for (const [route, files] of Object.entries(entry.routes ?? {})) {
		for (const file of files) {
			if (!byPath.has(file)) byPath.set(file, [])
			byPath.get(file).push(route)
		}
	}
	const routes = new Set()
	for (const file of paths) {
		if ((entry.ignore ?? []).some((pattern) => matchPattern(pattern, file))) continue
		const direct = byPath.get(file)
		if (direct) {
			for (const route of direct) routes.add(route)
			continue
		}
		if ((entry.shared ?? []).some((pattern) => matchPattern(pattern, file))) return all
		if (!entry.scope || (entry.scope ?? []).some((pattern) => matchPattern(pattern, file))) return all
	}
	return [...routes].sort()
}

function messageEntries(map, name, paths) {
	const entry = map.messages?.[name] ?? { scopes: [] }
	const found = []
	if (!Array.isArray(paths)) return found
	for (const file of paths) {
		for (const scope of entry.scopes ?? []) {
			if (!file.startsWith(scope.prefix)) continue
			const rest = file.slice(scope.prefix.length)
			if (!rest) continue
			const parts = rest.split('/')
			const locale = parts.length > 1 ? parts[0] : null
			const namespace = parts.length > 1 ? parts.slice(1).join('/').replace(/\.json$/, '') : null
			found.push({ file, locale, namespace, prefix: scope.prefix })
			break
		}
	}
	return found.sort((a, b) => a.file.localeCompare(b.file))
}

export function createPlan(map, owners, paths, eventName) {
	const normalized = owners.map((entry) => ({
		id: entry.id,
		dir: entry.dir ?? entry.id,
		paths: entry.paths ?? [`${entry.dir ?? entry.id}/`],
		imports: entry.imports ?? [],
		reads: entry.reads ?? [],
		deps: entry.deps ?? [],
		scripts: entry.scripts ?? {},
	}))
	const ownerFor = (path) => normalized.find((entry) => entry.paths.some((pattern) => matchPattern(pattern, path)))
	const isDocument = (path) => {
		if (ownerFor(path)) return false
		return (map.shared?.documents?.paths ?? []).some((pattern) => matchPattern(pattern, path))
	}
	const affectedEvents = map.affectedEvents ?? ['pull_request', 'push']
	let full = !affectedEvents.includes(eventName)
	if (!full && paths === null && map.fullWhen?.missingPaths !== false) full = true
	if (!full && Array.isArray(paths) && paths.length === 0 && map.fullWhen?.emptyPaths === true) full = true
	if (!full && Array.isArray(paths)) {
		if (paths.some((path) => (map.shared?.paths ?? []).some((pattern) => matchPattern(pattern, path)))) full = true
		else if (map.fullWhen?.unknownPaths !== false && paths.some((path) => !ownerFor(path) && !isDocument(path))) full = true
	}

	const allIds = normalized.map((entry) => entry.id).sort()
	const always = new Set(
		normalized
			.filter((entry) => (map.alwaysOwners ?? []).some((pattern) => matchPattern(pattern, entry.id) || matchPattern(pattern, entry.dir)))
			.map((entry) => entry.id),
	)
	const affected = new Set(full ? allIds : [])
	if (!full && Array.isArray(paths)) {
		const docReaders = (map.shared?.documents?.readers ?? []).filter((id) => normalized.some((entry) => entry.id === id))
		for (const path of paths) {
			const own = ownerFor(path)
			if (own) affected.add(own.id)
			else if (isDocument(path)) for (const reader of docReaders) affected.add(reader)
		}
	}
	let size
	do {
		size = affected.size
		for (const entry of normalized) {
			if (entry.imports.some((target) => affected.has(target))) affected.add(entry.id)
		}
	} while (affected.size !== size)
	const readers = normalized.filter((entry) => entry.reads.some((target) => affected.has(target))).map((entry) => entry.id)
	for (const id of readers) affected.add(id)
	const ownerList = [...affected].sort()
	const coverage = [...new Set([...ownerList, ...always])].sort()

	const pages = {}
	for (const name of Object.keys(map.pages ?? {})) pages[name] = pageRoutes(map, name, paths, full)
	const messages = {}
	for (const name of Object.keys(map.messages ?? {})) messages[name] = full ? [] : messageEntries(map, name, paths)

	const result = { full, changed: paths, owners: ownerList, coverage, jobs: [], matrices: {}, pages, messages, outputs: {} }
	const selected = new Set()
	const jobEntries = Object.entries(map.jobs ?? {})
	const ownerIds = new Map(normalized.map((entry) => [entry.id, entry]))
	const treeFor = (roots) => {
		const tree = new Set(roots)
		let grew = true
		while (grew) {
			grew = false
			for (const id of tree) {
				for (const dep of ownerIds.get(id)?.deps ?? []) {
					if (!tree.has(dep)) {
						tree.add(dep)
						grew = true
					}
				}
			}
		}
		return tree
	}
	const matches = (job) => {
		if (job.always) return true
		if (job.full !== false && full) return true
		if ((job.events ?? []).includes(eventName)) return true
		if (job.owner && ownerList.includes(job.owner)) return true
		if ((job.owners ?? []).some((id) => ownerList.includes(id))) return true
		if (job.ownersScript) {
			if (normalized.some((entry) => coverage.includes(entry.id) && entry.scripts?.[job.ownersScript])) return true
		}
		if (Array.isArray(paths) && (job.paths ?? []).some((pattern) => paths.some((path) => matchPattern(pattern, path)))) return true
		if (job.pages && (pages[job.pages]?.length ?? 0) > 0) return true
		if (job.messages && (messages[job.messages]?.length ?? 0) > 0) return true
		if (job.ownerTree && Array.isArray(paths)) {
			const tree = treeFor(job.ownerTree)
			if (paths.some((path) => {
				const own = ownerFor(path)
				return own && tree.has(own.id)
			})) return true
		}
		return false
	}
	let changed
	do {
		changed = false
		for (const [id, job] of jobEntries) {
			if (selected.has(id)) continue
			if (matches(job) || (job.jobs ?? []).some((need) => selected.has(need))) {
				selected.add(id)
				changed = true
			}
		}
	} while (changed)
	result.jobs = [...selected].sort()
	for (const [id, job] of jobEntries) {
		if (job.matrix === undefined) continue
		if (Number.isInteger(job.matrix?.shards)) {
			result.matrices[id] = { shard: Array.from({ length: job.matrix.shards }, (_, index) => index + 1) }
		} else {
			result.matrices[id] = job.matrix
		}
	}
	for (const [key, rule] of Object.entries(map.outputs ?? {})) {
		let value
		if (rule.full) value = full
		else if (rule.owner) value = ownerList.includes(rule.owner)
		else if (rule.owners === 'affected') value = ownerList
		else if (rule.owners === 'coverage') value = coverage
		else if (rule.owners === 'filtered') value = (rule.only ?? []).filter((id) => coverage.includes(id))
		else if (rule.job) value = selected.has(rule.job)
		else if (rule.jobs) value = rule.jobs.every((id) => selected.has(id))
		else if (rule.pages) value = pages[rule.pages] ?? []
		else if (rule.messages) value = messages[rule.messages] ?? []
		else if (rule.changed !== undefined) value = rule.changed ? paths : null
		result.outputs[key] = value
	}
	return result
}
