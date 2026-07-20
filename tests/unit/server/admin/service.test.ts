import { describe, expect, it, vi } from 'vitest';

import { USER_ROLES } from '$lib/server/auth/roles';
import { AdminService } from '$lib/server/admin/service';
import {
	AdminModelAlreadyExistsError,
	AdminModelCatalogVersionConflictError
} from '$lib/server/admin/repository';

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
	['generation_service_paused', false],
	['workbench_show_quality', false],
	['workbench_show_resolution', false],
	['workbench_show_custom_dimensions', false]
]);
const MODEL_ID = 'gpt-image-admin-service';
const MODEL_CAPABILITIES = {
	background: ['auto', 'opaque', 'transparent'],
	input_fidelity: ['high', 'low'],
	max_reference_images: 10,
	moderation: ['auto', 'low'],
	modes: ['generation', 'edit'],
	n: { default: 1, max: 10, min: 1 },
	output_compression: { default: 100, max: 100, min: 0, step: 1 },
	output_format: ['png', 'jpeg', 'webp'],
	quality: ['auto', 'low', 'medium', 'high'],
	schema_version: 1,
	size: ['auto', '1024x1024', '1536x1024', '1024x1536'],
	supports_mask: true
};
const ARBITRARY_MODEL_CAPABILITIES = {
	...MODEL_CAPABILITIES,
	schema_version: 2,
	size_policy: {
		default_size: '1024x1024',
		max_aspect_ratio: 3,
		max_height: 3824,
		max_pixels: 8_294_400,
		max_width: 3824,
		min_aspect_ratio: 1 / 3,
		min_height: 512,
		min_pixels: 655_360,
		min_width: 512,
		mode: 'arbitrary',
		preset_ratios: ['auto', '1:1', '3:4', '4:3', '3:2', '2:3', '9:16', '16:9', '4:7'],
		resolution_tiers: ['1k', '2k', '4k'],
		step: 16
	}
};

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
				workbench_show_custom_dimensions: false,
				workbench_show_quality: false,
				workbench_show_resolution: false,
				worker_concurrency: 4
			}
		});
	});

	it('returns only workbench visibility settings to authenticated consumers', async () => {
		const result = await service({
			readSettings: vi.fn().mockResolvedValue({ values: baseSettings })
		}).getWorkbenchSettings();
		expect(result).toEqual({
			settings: {
				workbench_show_custom_dimensions: false,
				workbench_show_quality: false,
				workbench_show_resolution: false
			}
		});
	});

	it('persists all workbench visibility switches through the settings patch', async () => {
		const actorId = crypto.randomUUID();
		const updateSettings = vi.fn().mockResolvedValue({
			values: new Map(baseSettings).set('workbench_show_quality', true)
				.set('workbench_show_resolution', true)
				.set('workbench_show_custom_dimensions', true)
		});
		const result = await service({ updateSettings }).updateSettings({
			actorId,
			patch: {
				workbench_show_custom_dimensions: true,
				workbench_show_quality: true,
				workbench_show_resolution: true
			},
			requestId: 'req_workbench_visibility',
			role: USER_ROLES.ADMIN
		});
		expect(updateSettings).toHaveBeenCalledWith({
			actorId,
			patch: {
				workbench_show_custom_dimensions: true,
				workbench_show_quality: true,
				workbench_show_resolution: true
			},
			requestId: 'req_workbench_visibility'
		});
		expect(result.settings).toMatchObject({
			workbench_show_custom_dimensions: true,
			workbench_show_quality: true,
			workbench_show_resolution: true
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

	it('validates and delegates a complete model creation including disabled models', async () => {
		const createModel = vi.fn().mockResolvedValue({ catalog_version: 1, model: { model_id: MODEL_ID } });
		const actorId = crypto.randomUUID();
		await expect(
			service({ createModel }).createModel({
				actorId,
				model: {
					capabilities: ARBITRARY_MODEL_CAPABILITIES,
					display_name: 'Service test model',
					enabled: false,
					expected_catalog_version: 0,
					model_id: MODEL_ID,
					reservation_bytes_per_output: 50_000_000
				},
				requestId: 'req_model_create',
				role: USER_ROLES.ADMIN
			})
		).resolves.toEqual({ catalog_version: 1, model: { model_id: MODEL_ID } });
		expect(createModel).toHaveBeenCalledWith({
			actorId,
			expectedCatalogVersion: 0,
			model: {
				capabilities: ARBITRARY_MODEL_CAPABILITIES,
				display_name: 'Service test model',
				enabled: false,
				model_id: MODEL_ID,
				reservation_bytes_per_output: 50_000_000
			},
			requestId: 'req_model_create'
		});
	});

	it('rejects incomplete creation and low privilege model writes before repository access', async () => {
		const createModel = vi.fn();
		const updateModel = vi.fn();
		const fixture = service({ createModel, updateModel });
		await expect(
			fixture.createModel({
				actorId: crypto.randomUUID(),
				model: {
					capabilities: MODEL_CAPABILITIES,
					display_name: 'Missing enabled',
					expected_catalog_version: 0,
					model_id: MODEL_ID,
					reservation_bytes_per_output: 1
				},
				requestId: 'req_invalid_model',
				role: USER_ROLES.ADMIN
			})
		).rejects.toMatchObject({ code: 'INVALID_REQUEST', status: 400 });
		await expect(
			fixture.updateModel({
				actorId: crypto.randomUUID(),
				modelId: MODEL_ID,
				patch: { enabled: true, expected_catalog_version: 0 },
				requestId: 'req_forbidden_model',
				role: USER_ROLES.USER
			})
		).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
		expect(createModel).not.toHaveBeenCalled();
		expect(updateModel).not.toHaveBeenCalled();
	});

	it('delegates PATCH with catalog CAS and maps catalog conflicts and duplicate IDs', async () => {
		const updateModel = vi.fn().mockResolvedValue({ catalog_version: 4, model: { model_id: MODEL_ID } });
		const actorId = crypto.randomUUID();
		const fixture = service({ updateModel });
		await fixture.updateModel({
			actorId,
			modelId: MODEL_ID,
			patch: { display_name: 'Updated model', expected_catalog_version: 3 },
			requestId: 'req_model_patch',
			role: USER_ROLES.SUPER_ADMIN
		});
		expect(updateModel).toHaveBeenCalledWith({
			actorId,
			expectedCatalogVersion: 3,
			modelId: MODEL_ID,
			patch: { display_name: 'Updated model' },
			requestId: 'req_model_patch'
		});

		updateModel.mockRejectedValueOnce(new AdminModelCatalogVersionConflictError());
		await expect(
			fixture.updateModel({
				actorId,
				modelId: MODEL_ID,
				patch: { enabled: true, expected_catalog_version: 3 },
				requestId: 'req_model_conflict',
				role: USER_ROLES.ADMIN
			})
		).rejects.toMatchObject({ code: 'MODEL_CATALOG_VERSION_CONFLICT', status: 409 });

		const createModel = vi.fn().mockRejectedValue(new AdminModelAlreadyExistsError());
		await expect(
			service({ createModel }).createModel({
				actorId,
				model: {
					capabilities: MODEL_CAPABILITIES,
					display_name: 'Duplicate model',
					enabled: true,
					expected_catalog_version: 3,
					model_id: MODEL_ID,
					reservation_bytes_per_output: 1
				},
				requestId: 'req_model_duplicate',
				role: USER_ROLES.ADMIN
			})
		).rejects.toMatchObject({ code: 'MODEL_ALREADY_EXISTS', status: 409 });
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
