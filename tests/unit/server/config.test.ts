import { describe, expect, it } from 'vitest';
import { parseConfig } from '$lib/server/config';

describe('server config', () => {
	it('uses safe defaults when optional environment variables are absent', () => {
		expect(parseConfig({})).toMatchObject({
			imageStorageRoot: './data/images',
			imageStorageRootConfigured: false,
			logLevel: 'info',
			nodeEnv: 'development'
		});
	});

	it('rejects an invalid configured origin', () => {
		expect(() => parseConfig({ APP_ORIGIN: 'not-a-url' })).toThrow();
	});

	it('tracks whether production supplied an explicit storage volume path', () => {
		expect(parseConfig({ NODE_ENV: 'production' }).imageStorageRootConfigured).toBe(false);
		expect(parseConfig({ NODE_ENV: 'production', IMAGE_STORAGE_ROOT: '/data/images' })).toMatchObject({
			imageStorageRoot: '/data/images',
			imageStorageRootConfigured: true
		});
	});
});
