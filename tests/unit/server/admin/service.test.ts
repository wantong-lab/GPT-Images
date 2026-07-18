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
	['generation_service_paused', false]
]);

function service(
	repository: Record<string, unknown> = {},
	coordinator?: { reconcile: ReturnType<typeof vi.fn>; start: ReturnType<typeof vi.fn> }
) {
	return new AdminService(repository as never, config, coordinator as never);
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

	it('returns only the HMAC configured state to SUPER_ADMIN settings reads', async () => {
		const result = await service({ readSettings: vi.fn().mockResolvedValue({ values: baseSettings }) }).getSettings(USER_ROLES.SUPER_ADMIN);
		expect(result.sso).toEqual({ hmac_configured: true });
		expect(result.settings).not.toHaveProperty('new_api_public_url');
	});

	it('rejects a low privilege integration address read and update before repository access', async () => {
		const getIntegrationAddresses = vi.fn();
		const updateIntegrationAddresses = vi.fn();
		const fixture = service({ getIntegrationAddresses, updateIntegrationAddresses });
		await expect(fixture.getIntegrationAddresses(USER_ROLES.ADMIN)).rejects.toMatchObject({
			code: 'FORBIDDEN',
			status: 403
		});
		await expect(
			fixture.updateIntegrationAddresses({
				actorId: crypto.randomUUID(),
				patch: {
					expected_candidate_version: 1,
					new_api_public_url: 'https://attacker.example',
					new_api_web_url: 'http://10.0.0.2:3000',
					new_api_worker_url: 'http://10.0.0.2:3000'
				},
				requestId: 'req_admin_test',
				role: USER_ROLES.ADMIN
			})
		).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
		expect(getIntegrationAddresses).not.toHaveBeenCalled();
		expect(updateIntegrationAddresses).not.toHaveBeenCalled();
	});

	it('allows the accepted same private IP test topology across all three addresses', async () => {
		const updateIntegrationAddresses = vi.fn().mockResolvedValue({ candidate_version: 2 });
		await expect(
			service({ updateIntegrationAddresses }).updateIntegrationAddresses({
				actorId: crypto.randomUUID(),
				patch: {
					expected_candidate_version: 1,
					new_api_public_url: 'http://10.0.0.2:3000',
					new_api_web_url: 'http://10.0.0.2:3000',
					new_api_worker_url: 'http://10.0.0.2:3000'
				},
				requestId: 'req_admin_test',
				role: USER_ROLES.SUPER_ADMIN
			})
		).resolves.toEqual({ candidate_version: 2 });
		expect(updateIntegrationAddresses).toHaveBeenCalledWith(
			expect.objectContaining({
				publicUrl: 'http://10.0.0.2:3000',
				webUrl: 'http://10.0.0.2:3000',
				workerUrl: 'http://10.0.0.2:3000'
			})
		);
	});

	it('starts and reconciles a persisted integration address promotion without rolling back the draft', async () => {
		const getIntegrationAddresses = vi.fn().mockResolvedValue({ candidate_version: 2 });
		const updateIntegrationAddresses = vi.fn().mockResolvedValue({ candidate_version: 2 });
		const coordinator = {
			reconcile: vi.fn().mockRejectedValue(new Error('participant unavailable')),
			start: vi.fn().mockRejectedValue(new Error('participant unavailable'))
		};
		const fixture = service({ getIntegrationAddresses, updateIntegrationAddresses }, coordinator);

		await expect(fixture.getIntegrationAddresses(USER_ROLES.SUPER_ADMIN)).resolves.toEqual({
			candidate_version: 2
		});
		await expect(
			fixture.updateIntegrationAddresses({
				actorId: crypto.randomUUID(),
				patch: {
					expected_candidate_version: 1,
					new_api_public_url: 'http://10.0.0.2:3000',
					new_api_web_url: 'http://10.0.0.2:3000',
					new_api_worker_url: 'http://10.0.0.2:3000'
				},
				requestId: 'req_promotion_start',
				role: USER_ROLES.SUPER_ADMIN
			})
		).resolves.toEqual({ candidate_version: 2 });
		expect(coordinator.reconcile).toHaveBeenCalledOnce();
		expect(coordinator.start).toHaveBeenCalledWith('req_promotion_start');
		expect(updateIntegrationAddresses).toHaveBeenCalledOnce();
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
