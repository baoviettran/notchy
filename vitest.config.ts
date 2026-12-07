import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vitest/config';

export default defineConfig({
	plugins: [sveltekit()],
	test: {
		include: ['src/**/*.{test,spec}.{js,ts}', 'scripts/**/*.{test,spec}.{mjs,js}'],
		exclude: ['src/tests/unit/components/**', 'src/tests/e2e/**', 'scripts/release-dogfood.test.mjs', 'scripts/release-gates.test.mjs', 'scripts/release-version.test.mjs'],
		environment: 'node',
		setupFiles: ['src/tests/unit/helpers/setup-dom.ts'],
		coverage: {
			provider: 'istanbul',
			reporter: ['text', 'text-summary', 'html', 'json-summary'],
			reportsDirectory: 'coverage',
			include: ['src/lib/**/*.ts', 'src/lib/**/*.svelte'],
			exclude: [
				'src/lib/paraglide/**',
				'src/lib/db/migrations/**',
				'src/lib/stores/**',  // $state() runes incompatible with Istanbul instrumentation
				'src/lib/**/*.svelte.ts',  // instrumenting class-field runes changes their required placement
				'src/**/*.d.ts',
				'src/tests/**'
			]
		}
	}
});
