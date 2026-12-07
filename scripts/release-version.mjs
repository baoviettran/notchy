// scripts/release-version.mjs
//
// Single owner of Notchy's version number. Every file that declares the app
// version is listed in VERSION_SOURCES, so a release bumps them together and CI
// fails when they drift.
//
//   node scripts/release-version.mjs check
//   node scripts/release-version.mjs bump 0.3.0

import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

const jsonField = (key, prefix = '') => ({
	read: (text) => {
		const value = JSON.parse(text)[key];
		return typeof value === 'string' && value.startsWith(prefix) ? value.slice(prefix.length) : undefined;
	},
	// Rewrites only the one line so key order and formatting stay untouched.
	write: (text, from, to) =>
		replaceOnce(text, `"${key}": "${prefix}${from}"`, `"${key}": "${prefix}${to}"`),
});

// Cargo.lock lists every dependency with `version = …`; only the entry right after `name = "notchy"` is ours.
const cargoLockEntry = {
	read: (text) => text.match(/^name = "notchy"\nversion = "([^"]+)"/m)?.[1],
	write: (text, from, to) =>
		replaceOnce(text, `name = "notchy"\nversion = "${from}"`, `name = "notchy"\nversion = "${to}"`),
};

const cargoPackage = {
	read: (text) => text.match(/^\[package\][^[]*?^version\s*=\s*"([^"]+)"/ms)?.[1],
	write: (text, from, to) => {
		const header = text.indexOf('[package]');
		const next = text.indexOf('\n[', header + 1);
		const end = next === -1 ? text.length : next;
		const section = replaceOnce(text.slice(header, end), `version = "${from}"`, `version = "${to}"`);
		return text.slice(0, header) + section + text.slice(end);
	},
};

export const VERSION_SOURCES = [
	{ file: 'package.json', ...jsonField('version') },
	{ file: 'src-tauri/tauri.conf.json', ...jsonField('version') },
	{ file: 'src-tauri/Cargo.toml', ...cargoPackage },
	{ file: 'src-tauri/Cargo.lock', ...cargoLockEntry },
	{ file: 'messages/en.json', ...jsonField('settings_version', 'Notchy v') },
	{ file: 'messages/vi.json', ...jsonField('settings_version', 'Notchy v') },
];

function replaceOnce(text, from, to) {
	const index = text.indexOf(from);
	if (index === -1 || text.indexOf(from, index + 1) !== -1) {
		throw new Error(`expected exactly one occurrence of ${JSON.stringify(from)}`);
	}
	return text.slice(0, index) + to + text.slice(index + from.length);
}

export async function readVersions(root) {
	const versions = {};
	for (const source of VERSION_SOURCES) {
		const text = await readFile(path.join(root, source.file), 'utf8');
		const version = source.read(text);
		if (!version) throw new Error(`${source.file} declares no recognisable version`);
		versions[source.file] = version;
	}
	return versions;
}

export function assertSingleVersion(versions) {
	const distinct = new Set(Object.values(versions));
	if (distinct.size !== 1) {
		const details = Object.entries(versions)
			.map(([file, version]) => `${file} declares ${version}`)
			.join(', ');
		throw new Error(`version mismatch: ${details}`);
	}
	return [...distinct][0];
}

function parse(version) {
	const match = SEMVER.exec(version);
	if (!match) throw new Error(`${JSON.stringify(version)} is not semver (MAJOR.MINOR.PATCH[-pre])`);
	return { core: match.slice(1, 4).map(Number), pre: match[4] };
}

function compare(a, b) {
	for (let i = 0; i < 3; i++) if (a.core[i] !== b.core[i]) return a.core[i] - b.core[i];
	if (a.pre === b.pre) return 0;
	if (a.pre === undefined) return 1;
	if (b.pre === undefined) return -1;
	return a.pre.localeCompare(b.pre, 'en', { numeric: true });
}

export function assertNextVersion(current, next) {
	if (compare(parse(next), parse(current)) <= 0) {
		throw new Error(`${next} is not newer than the current ${current}`);
	}
}

export async function bumpVersion(root, next) {
	const current = assertSingleVersion(await readVersions(root));
	assertNextVersion(current, next);
	for (const source of VERSION_SOURCES) {
		const file = path.join(root, source.file);
		await writeFile(file, source.write(await readFile(file, 'utf8'), current, next));
	}
	assertSingleVersion(await readVersions(root));
	return { from: current, to: next };
}

async function main([command, next]) {
	const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
	if (command === 'check') {
		console.log(`version ${assertSingleVersion(await readVersions(root))} declared consistently in ${VERSION_SOURCES.length} files`);
	} else if (command === 'bump' && next) {
		const { from, to } = await bumpVersion(root, next);
		console.log(`bumped ${from} -> ${to} in ${VERSION_SOURCES.map((source) => source.file).join(', ')}`);
	} else {
		console.error('usage: node scripts/release-version.mjs check | bump <version>');
		process.exit(2);
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	main(process.argv.slice(2)).catch((error) => {
		console.error(error.message);
		process.exit(1);
	});
}
