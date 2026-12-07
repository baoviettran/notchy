import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

// A calendar DATE ("today") must come from the local clock. UTC instants
// (created_at/updated_at, timestamps) may still use toISOString() — this guard
// only rejects the pattern that turns an instant into a civil date.
const SRC = join(process.cwd(), 'src');
const SKIP_PREFIXES = ['tests', join('lib', 'paraglide')];
const SOURCE_EXT = /\.(ts|svelte)$/;
const UTC_TODAY = /new Date\(\)\.toISOString\(\)\.(split\('T'\)\[0\]|slice\(0, ?10\))/;

function sourceFiles(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) return sourceFiles(full);
		return SOURCE_EXT.test(entry.name) ? [full] : [];
	});
}

describe('no UTC-derived "today" in the frontend', () => {
	it('derives every calendar date from the local clock', () => {
		const offenders = sourceFiles(SRC)
			.filter((file) => {
				const rel = relative(SRC, file);
				return !SKIP_PREFIXES.some((prefix) => rel === prefix || rel.startsWith(prefix + sep));
			})
			.flatMap((file) =>
				readFileSync(file, 'utf8')
					.split('\n')
					.map((line, i) => ({ file: relative(process.cwd(), file), line: i + 1, text: line.trim() }))
					.filter(({ text }) => UTC_TODAY.test(text))
					.map(({ file: path, line, text }) => `${path}:${line}  ${text}`)
			);

		expect(offenders).toEqual([]);
	});
});
