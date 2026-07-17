import { describe, expect, it, vi } from 'vitest';

import { USER_ROLES } from '$lib/server/auth/roles';
import { AdminService } from '$lib/server/admin/service';

const config = {
	appOrigin: 'https://images.example.test',
	databaseUrl: 'postgres://image:test@localhost/image',
	imageSsoHmacFile: '/run/secrets/image_sso_hmac',
	imageStorageRoot: './data/images',
	imageStorageRootConfigured: true,
	logLevel: 'silent',
	newApiBootstrapInternalUrl: 'http://new-api:3000',
	nodeEnv: 'test',
	redisUrl: 'redis://localhost:6379'
} as const;

const baseSettings = new Map<string, unknown>([
	['default_quota_bytes', 5_368_709_120],
	['retention_days', 0],
	['per_user_running_limit', 1],
	['per_user_queued_limit', 3],
	['worker_concurrency', 4],
	['max_outputs_per_job', 10],
	['generation_service_paused', false],
	['new_api_public_url', 'https://api.example.test'],
	['new_api_internal_url', 'http://new-api:3000']
]);

function service(repository: Record<string, unknown> = {}) {
	return new AdminService(repository as never, config);
}

describe('AdminService', () => {
	it('hides New API URL and SSO fields from ADMIN reads', async () => {
		const result = await service({ readSettings: vi.fn().mockResolvedValue({ values: baseSettings }) }).getSettings(USER_ROLES.ADMIN);
		expect(result).toEqual({
			settings: {
				default_quota_bytes: 5_368_709_120,
				generation_service_paused: false,
				max_outputs_per_job: 10,
				per_user_queued_limit: 3,
				per_user_running_limit: 1,
				retention_days: 0,
				worker_concurrency: 4
			}
		});
	});

	it('returns URLs and only the HMAC configured state to SUPER_ADMIN', async () => {
		const result = await service({ readSettings: vi.fn().mockResolvedValue({ values: baseSettings }) }).getSettings(USER_ROLES.SUPER_ADMIN);
		expect(result).toEqual({
			settings: expect.objectContaining({
				new_api_internal_url: 'http://new-api:3000',
				new_api_public_url: 'https://api.example.test'
			}),
			sso: { hmac_configured: true }
		});
	});

	it('rejects a low privilege URL update before repository mutation', async () => {
		const updateSettings = vi.fn();
		await expect(
			service({ readSettings: vi.fn().mockResolvedValue({ values: baseSettings }), updateSettings }).updateSettings({
				actorId: crypto.randomUUID(),
				patch: { new_api_public_url: 'https://attacker.example' },
				requestId: 'req_admin_test',
				role: USER_ROLES.ADMIN
			})
		).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
		expect(updateSettings).not.toHaveBeenCalled();
	});

	it('normalizes URLs and rejects equal public/internal origins', async () => {
		const updateSettings = vi.fn();
		await expect(
			service({ readSettings: vi.fn().mockResolvedValue({ values: baseSettings }), updateSettings }).updateSettings({
				actorId: crypto.randomUUID(),
				patch: {
					new_api_internal_url: 'https://api.example.test'
				},
				requestId: 'req_admin_test',
				role: USER_ROLES.SUPER_ADMIN
			})
		).rejects.toMatchObject({ code: 'INVALID_REQUEST', status: 400 });
		expect(updateSettings).not.toHaveBeenCalled();
	});

	it('requires fixed quota bytes and delegates the audited update', async () => {
		const updateUserQuota = vi.fn().mockResolvedValue({ quota: { mode: 'fixed' } });
		const repo = { updateUserQuota };
		const userId = crypto.randomUUID();
		await expect(
			service(repo).updateUserQuota({
				actorId: crypto.randomUUID(),
				patch: { mode: 'fixed' },
				requestId: 'req_admin_test',
				userId
			})
		).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
		await service(repo).updateUserQuota({
			actorId: crypto.randomUUID(),
			patch: { mode: 'fixed', quota_bytes: 10_000 },
			requestId: 'req_admin_test',
			userId
		});
		expect(updateUserQuota).toHaveBeenCalledWith(expect.objectContaining({ mode: 'fixed', quotaBytes: 10_000, userId }));
	});
});
