// scripts/release-version.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { assertNextVersion, bumpVersion, readVersions, VERSION_SOURCES } from './release-version.mjs';

async function fixtureRepo(version) {
	const root = await mkdtemp(path.join(tmpdir(), 'release-version-'));
	await mkdir(path.join(root, 'src-tauri'));
	await mkdir(path.join(root, 'messages'));
	await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'notchy', version }, null, 2) + '\n');
	await writeFile(path.join(root, 'src-tauri/tauri.conf.json'), JSON.stringify({ productName: 'Notchy', version }, null, 2) + '\n');
	await writeFile(
		path.join(root, 'src-tauri/Cargo.toml'),
		`[package]\nname = "notchy"\nversion = "${version}"\n\n[dependencies]\nlog = "0.4"\n`
	);
	await writeFile(
		path.join(root, 'src-tauri/Cargo.lock'),
		`[[package]]\nname = "log"\nversion = "${version}"\n\n[[package]]\nname = "notchy"\nversion = "${version}"\ndependencies = [\n "log",\n]\n`
	);
	for (const locale of ['en', 'vi']) {
		await writeFile(
			path.join(root, `messages/${locale}.json`),
			JSON.stringify({ settings_title: 'Settings', settings_version: `Notchy v${version}` }, null, 2) + '\n'
		);
	}
	return root;
}

test('reads the version declared by every source', async () => {
	const root = await fixtureRepo('0.2.2');
	try {
		const versions = await readVersions(root);
		assert.deepEqual(Object.keys(versions).sort(), VERSION_SOURCES.map((source) => source.file).sort());
		assert.ok(Object.values(versions).every((value) => value === '0.2.2'));
	} finally {
		await rm(root, { recursive: true });
	}
});

test('bump rewrites every source and leaves other entries alone', async () => {
	const root = await fixtureRepo('0.2.2');
	try {
		await bumpVersion(root, '0.3.0');
		const versions = await readVersions(root);
		assert.ok(Object.values(versions).every((value) => value === '0.3.0'), JSON.stringify(versions));

		const lock = await readFile(path.join(root, 'src-tauri/Cargo.lock'), 'utf8');
		assert.match(lock, /name = "log"\nversion = "0\.2\.2"/);
		const cargo = await readFile(path.join(root, 'src-tauri/Cargo.toml'), 'utf8');
		assert.match(cargo, /log = "0\.4"/);
		const en = JSON.parse(await readFile(path.join(root, 'messages/en.json'), 'utf8'));
		assert.equal(en.settings_title, 'Settings');
		assert.equal(en.settings_version, 'Notchy v0.3.0');
	} finally {
		await rm(root, { recursive: true });
	}
});

test('bump refuses a tree whose sources already disagree', async () => {
	const root = await fixtureRepo('0.2.2');
	try {
		await writeFile(path.join(root, 'src-tauri/tauri.conf.json'), JSON.stringify({ version: '0.2.1' }) + '\n');
		await assert.rejects(bumpVersion(root, '0.3.0'), /version mismatch/);
	} finally {
		await rm(root, { recursive: true });
	}
});

test('next version must be valid semver and strictly newer', () => {
	assert.doesNotThrow(() => assertNextVersion('0.2.2', '0.3.0'));
	assert.doesNotThrow(() => assertNextVersion('0.2.2', '0.2.3'));
	assert.doesNotThrow(() => assertNextVersion('0.2.2', '0.3.0-rc.1'));
	assert.doesNotThrow(() => assertNextVersion('0.3.0-rc.1', '0.3.0'));
	assert.throws(() => assertNextVersion('0.2.2', '0.2.2'), /not newer/);
	assert.throws(() => assertNextVersion('0.2.2', '0.2.1'), /not newer/);
	assert.throws(() => assertNextVersion('0.3.0', '0.3.0-rc.1'), /not newer/);
	assert.throws(() => assertNextVersion('0.2.2', 'v0.3.0'), /semver/);
	assert.throws(() => assertNextVersion('0.2.2', '0.3'), /semver/);
});

test('the real repository declares one version everywhere', async () => {
	const versions = await readVersions(process.cwd());
	assert.equal(new Set(Object.values(versions)).size, 1, JSON.stringify(versions));
});
