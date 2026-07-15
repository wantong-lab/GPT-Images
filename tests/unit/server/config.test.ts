import { describe, expect, it } from 'vitest';
import { parseConfig } from '$lib/server/config';

describe('server config', () => {
	it('uses safe defaults when optional environment variables are absent', () => {
		expect(parseConfig({})).toMatchObject({
			imageStorageRoot: './data/images',
			logLevel: 'info',
			nodeEnv: 'development'
		});
	});

	it('rejects an invalid configured origin', () => {
		expect(() => parseConfig({ APP_ORIGIN: 'not-a-url' })).toThrow();
	});
});
