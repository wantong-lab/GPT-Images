import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';

import type { AppConfig } from '$lib/server/config';
import { FileStorage } from '$lib/server/storage';
import { TokenService } from '$lib/server/token/service';
import { SubmissionRepository } from '$lib/server/jobs/submission-repository';
import { JobSubmissionService } from '$lib/server/jobs/submission-service';
import {
	createJobSubmissionRuntime,
	JobSubmissionRuntimeConfigurationError
} from '$lib/server/jobs/runtime';

function config(overrides: Partial<AppConfig> = {}): AppConfig {
	return {
		appOrigin: 'https://images.example.test',
		databaseUrl: 'postgres://image-postgres/image-platform',
		imageSsoHmacFile: '/run/secrets/image_sso_hmac',
		imageStorageRoot: '/data/images',
		imageStorageRootConfigured: true,
		logLevel: 'silent',
		nodeEnv: 'test',
		redisUrl: 'redis://image-redis:6379/0',
		...overrides
	};
}

describe('job submission runtime', () => {
	it('assembles the service from explicit independent storage, Token and queue dependencies', () => {
		const pool = {} as Pool;
		const storage = {} as FileStorage;
		const tokens = {} as TokenService;
		const enqueue = vi.fn();
		const runtime = createJobSubmissionRuntime(config(), pool, {
			enqueue,
			logger: { warn: vi.fn() },
			storage,
			tokens
		});

		expect(runtime.repository).toBeInstanceOf(SubmissionRepository);
		expect(runtime.service).toBeInstanceOf(JobSubmissionService);
		expect(runtime.storage).toBe(storage);
	});

	it.each([
		['databaseUrl', { databaseUrl: undefined }],
		['redisUrl', { redisUrl: undefined }]
	] as const)('fails closed when %s is absent', (_field, override) => {
		expect(() =>
			createJobSubmissionRuntime(config(override), {} as Pool, {
				enqueue: vi.fn(),
				logger: { warn: vi.fn() },
				storage: {} as FileStorage,
				tokens: {} as TokenService
			})
		).toThrow(JobSubmissionRuntimeConfigurationError);
	});
});
