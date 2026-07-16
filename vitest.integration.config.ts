import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
	resolve: {
		alias: {
			$lib: fileURLToPath(new URL('./src/lib', import.meta.url))
		}
	},
	test: {
		clearMocks: true,
		environment: 'node',
		fileParallelism: false,
		hookTimeout: 30_000,
		include: ['tests/integration/**/*.test.ts'],
		testTimeout: 30_000
	}
});
