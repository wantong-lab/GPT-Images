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
		expect(() => parseConfig({ APP_ORIGIN: 'https://images.example/path' })).toThrow();
		expect(() => parseConfig({ APP_ORIGIN: 'http://images.example', NODE_ENV: 'production' })).toThrow();
	});

	it('normalizes safe origins and rejects dangerous bootstrap URLs', () => {
		expect(
			parseConfig({
				APP_ORIGIN: 'https://Images.Example:443',
				NEW_API_BOOTSTRAP_INTERNAL_URL: 'http://new-api:3000'
			})
		).toMatchObject({
			appOrigin: 'https://images.example',
			newApiBootstrapInternalUrl: 'http://new-api:3000'
		});

		for (const value of [
			'file:///etc/passwd',
			'http://user:password@new-api:3000',
			'http://127.0.0.1:3000',
			'http://169.254.169.254:3000',
			'https://new-api:3000/path?query=1'
		]) {
			expect(() => parseConfig({ NEW_API_BOOTSTRAP_INTERNAL_URL: value }), value).toThrow();
		}
	});

	it('tracks whether production supplied an explicit storage volume path', () => {
		expect(parseConfig({ NODE_ENV: 'production' }).imageStorageRootConfigured).toBe(false);
		expect(parseConfig({ NODE_ENV: 'production', IMAGE_STORAGE_ROOT: '/data/images' })).toMatchObject({
			imageStorageRoot: '/data/images',
			imageStorageRootConfigured: true
		});
	});

	it('keeps the worker HMAC secret outside the image-web configuration boundary', () => {
		const config = parseConfig({
			IMAGE_SSO_HMAC_FILE: '/run/secrets/image_sso_hmac',
			IMAGE_WORKER_HMAC_FILE: '/run/secrets/image_worker_hmac'
		});

		expect(config.imageSsoHmacFile).toBe('/run/secrets/image_sso_hmac');
		expect(config).not.toHaveProperty('imageWorkerHmacFile');
		expect(JSON.stringify(config)).not.toContain('image_worker_hmac');
	});
});
