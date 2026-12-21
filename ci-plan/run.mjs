#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

export function resolveVersion(baseDir = HERE, pointer = 'current') {
	const versions = JSON.parse(readFileSync(join(baseDir, 'versions.json'), 'utf8'))
	const named = ['last', 'current', 'next'].includes(pointer)
	const version = named ? versions[pointer] : pointer
	if (!version || (named && typeof version !== 'string')) {
		throw new Error(`The plan module pointer "${pointer}" is empty`)
	}
	if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`Not a plan module version: ${pointer} -> ${version}`)
	const file = join(baseDir, 'versions', version, 'plan.mjs')
	if (!existsSync(file)) throw new Error(`The plan module version ${version} does not exist`)
	return { version, file }
}

function flag(args, name, fallback) {
	const index = args.indexOf(name)
	if (index === -1) return fallback
	const value = args[index + 1]
	if (!value || value.startsWith('--')) throw new Error(`${name} needs a value`)
	return value
}

export async function main(args = process.argv.slice(2)) {
	const root = resolve(flag(args, '--root', process.cwd()))
	const mapPath = resolve(root, flag(args, '--map', '.github/ci-map.json'))
	const pointer = flag(args, '--version', 'current')
	const map = JSON.parse(readFileSync(mapPath, 'utf8'))
	const { version, file } = resolveVersion(HERE, pointer)
	const { changedPaths, createPlan, readOwners } = await import(pathToFileURL(file).href)
	const owners = readOwners(root, map)
	if (owners.length === 0) throw new Error('The map names no packages')
	const eventName = process.env.GITHUB_EVENT_NAME ?? process.env.EVENT_NAME
	let paths = null
	try {
		const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH ?? process.env.EVENT_PATH, 'utf8'))
		paths = changedPaths(eventName, event, (gitArgs) =>
			execFileSync('git', gitArgs, { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }),
		)
	} catch {
		paths = null
	}
	const result = createPlan(map, owners, paths, eventName)
	const outputs = {
		// Map outputs come first so they cannot replace the documented ones.
		...result.outputs,
		plan: result,
		full: result.full,
		changed: result.changed,
		owners: result.owners,
		jobs: result.jobs,
		matrices: result.matrices,
		pages: result.pages,
		messages: result.messages,
	}
	if (process.env.GITHUB_OUTPUT) {
		appendFileSync(
			process.env.GITHUB_OUTPUT,
			Object.entries(outputs).map(([key, value]) => `${key}=${JSON.stringify(value)}\n`).join(''),
		)
	}
	if (process.env.GITHUB_STEP_SUMMARY) {
		const lines = [
			'### CI change plan',
			'',
			`- Plan module: ${version} (${pointer})`,
			`- Mode: ${result.full ? 'full validation' : 'affected only'}`,
			`- Jobs: ${result.jobs.join(', ') || 'none'}`,
			`- Owners: ${result.owners.length}`,
		]
		appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`)
	}
	console.log(`CI plan: ${result.full ? 'full' : 'affected only'}; plan module ${version}; jobs: ${result.jobs.join(', ') || 'none'}; owners: ${result.owners.length}`)
	return result
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	main().catch((error) => {
		console.error(`CI plan failed: ${error.message}`)
		process.exitCode = 1
	})
}
