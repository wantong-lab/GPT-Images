import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';

import type { AppConfig } from '$lib/server/config';
import {
	createTokenRuntime,
	TokenRuntimeConfigurationError
} from '$lib/server/token/runtime';

function config(overrides: Partial<AppConfig> = {}): AppConfig {
	return {
		imageSsoHmacFile: '/run/secrets/image_sso_hmac',
		imageStorageRoot: '/data/images',
		imageStorageRootConfigured: true,
		logLevel: 'silent',
		nodeEnv: 'test',
		...overrides
	};
}

function poolWithSetting(value: unknown) {
	const query = vi.fn().mockResolvedValue({ rows: [{ value }] });
	return { pool: { query } as unknown as Pool, query };
}

describe('Token runtime', () => {
	it('requires the image-web HMAC secret independently of Worker configuration', () => {
		expect(() => createTokenRuntime(config({ imageSsoHmacFile: undefined }), {} as Pool)).toThrow(
			TokenRuntimeConfigurationError
		);
	});

	it.each([null, '', 'https://api.example.test/path', 'http://127.0.0.1:3000'])(
		'fails closed when the persisted New API internal URL is missing or unsafe: %s',
		async (value) => {
			const { pool, query } = poolWithSetting(value);
			const runtime = createTokenRuntime(
				config({ newApiBootstrapInternalUrl: 'http://bootstrap-new-api:3000' }),
				pool
			);

			await expect(runtime.service.listTokens(7)).rejects.toMatchObject({
				code: 'TOKEN_SERVICE_UNAVAILABLE',
				status: 503
			});
			expect(query).toHaveBeenCalledOnce();
		}
	);

	it('maps PostgreSQL setting lookup failure to a stable unavailable error', async () => {
		const query = vi.fn().mockRejectedValue(new Error('database unavailable'));
		const runtime = createTokenRuntime(config(), { query } as unknown as Pool);

		await expect(runtime.service.listTokens(7)).rejects.toMatchObject({
			code: 'TOKEN_SERVICE_UNAVAILABLE',
			status: 503
		});
	});
});
