import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DTO_GUARD_EXCLUSIONS } from '$lib/db/native/dto-guards';

function read(relativePath: string): string {
	return readFileSync(join(process.cwd(), relativePath), 'utf8');
}

function generatedTypeNames(): Set<string> {
	const source = read('src/lib/native/contracts.generated.ts');
	return new Set([...source.matchAll(/^export type (\w+)/gm)].map((match) => match[1]));
}

function exportedClientTypeNames(): Set<string> {
	const source = read('src/lib/db/client.ts');
	const names = new Set<string>();

	for (const block of source.matchAll(/export type \{([\s\S]*?)\}/g)) {
		for (const entry of block[1].split(',')) {
			const trimmed = entry.trim();
			if (!trimmed) continue;
			names.add(trimmed.split(/\s+as\s+/).pop()!);
		}
	}

	for (const match of source.matchAll(/^export interface (\w+)/gm)) {
		names.add(match[1]);
	}

	for (const match of source.matchAll(/^export type (\w+)(?:<[^>]*>)?\s*=/gm)) {
		names.add(match[1]);
	}

	return names;
}

function sharedDtoNames(): Set<string> {
	const generated = generatedTypeNames();
	return new Set([...exportedClientTypeNames()].filter((name) => generated.has(name)));
}

function lowerFirst(name: string): string {
	return name.charAt(0).toLowerCase() + name.slice(1);
}

describe('native DTO guards', () => {
	it('guards every DTO shared between the client and the generated contracts', () => {
		const guardsSource = read('src/lib/db/native/dto-guards.ts');

		const missing = [...sharedDtoNames()].filter(
			(name) =>
				!new RegExp('^export const ' + lowerFirst(name) + 'IsRustShaped\\b', 'm').test(guardsSource) &&
				!(name in DTO_GUARD_EXCLUSIONS)
		);

		expect(missing).toEqual([]);
	});

	it('computes a non-empty pair set containing the core DTOs', () => {
		const pairs = sharedDtoNames();

		expect(pairs.size).toBeGreaterThan(0);
		expect(pairs.has('Transaction')).toBe(true);
		expect(pairs.has('ToBudgetBreakdown')).toBe(true);
	});
});
