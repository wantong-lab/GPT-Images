import { afterEach, describe, expect, it } from 'vitest';

import {
	getWorkerConfig,
	parseWorkerConfig,
	resetWorkerConfigForTests
} from '$lib/server/worker/config';

const completeEnvironment = {
	DATABASE_URL: 'postgres://image-worker@postgres/image',
	IMAGE_STORAGE_ROOT: '/data/images',
	IMAGE_WORKER_HMAC_FILE: '/run/secrets/image_worker_hmac',
	NODE_ENV: 'production',
	REDIS_URL: 'redis://image-redis:6379/0'
} as const;

describe('image Worker configuration', () => {
	afterEach(() => resetWorkerConfigForTests());

	it.each([
		'DATABASE_URL',
		'IMAGE_STORAGE_ROOT',
		'IMAGE_WORKER_HMAC_FILE',
		'REDIS_URL'
	] as const)('requires %s independently of image-web configuration', (name) => {
		const source: NodeJS.ProcessEnv = { ...completeEnvironment };
		delete source[name];

		expect(() => parseWorkerConfig(source)).toThrow();
	});

	it('rejects empty mandatory values', () => {
		expect(() => parseWorkerConfig({ ...completeEnvironment, REDIS_URL: '   ' })).toThrow();
	});

	it('returns only the Worker-owned configuration boundary', () => {
		const config = parseWorkerConfig({
			...completeEnvironment,
			APP_ORIGIN: 'https://images.example.test',
			IMAGE_SSO_HMAC_FILE: '/run/secrets/image_sso_hmac',
			LOG_LEVEL: 'debug',
			NEW_API_BOOTSTRAP_INTERNAL_URL: 'http://new-api:3000'
		});

		expect(config).toEqual({
			databaseUrl: completeEnvironment.DATABASE_URL,
			imageStorageRoot: completeEnvironment.IMAGE_STORAGE_ROOT,
			imageWorkerHmacFile: completeEnvironment.IMAGE_WORKER_HMAC_FILE,
			logLevel: 'debug',
			nodeEnv: 'production',
			redisUrl: completeEnvironment.REDIS_URL
		});
		expect(Object.isFrozen(config)).toBe(true);
		expect(config).not.toHaveProperty('appOrigin');
		expect(config).not.toHaveProperty('imageSsoHmacFile');
		expect(config).not.toHaveProperty('newApiBootstrapInternalUrl');
	});

	it('caches one immutable process configuration until explicitly reset', () => {
		const first = getWorkerConfig(completeEnvironment);
		const second = getWorkerConfig({ ...completeEnvironment, REDIS_URL: 'redis://other:6379/0' });

		expect(second).toBe(first);
		expect(second.redisUrl).toBe(completeEnvironment.REDIS_URL);
	});
});
