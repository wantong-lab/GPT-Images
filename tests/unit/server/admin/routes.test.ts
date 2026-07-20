import { beforeEach, describe, expect, it, vi } from 'vitest';

const runtimeMocks = vi.hoisted(() => ({ getAdminRuntime: vi.fn() }));
const configMocks = vi.hoisted(() => ({ getConfig: vi.fn() }));

vi.mock('$lib/server/admin/runtime', () => runtimeMocks);
vi.mock('$lib/server/config', () => configMocks);

import { GET as getSettings, PATCH as patchSettings } from '../../../../src/routes/api/v1/admin/settings/+server';
import { GET as getWorkbenchSettings } from '../../../../src/routes/api/v1/workbench/settings/+server';
import {
	GET as getIntegrationAddresses,
	PUT as putIntegrationAddresses
} from '../../../../src/routes/api/v1/admin/integration/addresses/+server';
import {
	GET as getModels,
	POST as postModel
} from '../../../../src/routes/api/v1/admin/models/+server';
import { PATCH as patchModel } from '../../../../src/routes/api/v1/admin/models/[model_id]/+server';
import { PUT as putQuota } from '../../../../src/routes/api/v1/admin/users/[user_id]/quota/+server';
import { AppError } from '$lib/server/errors';
import type { RequestAuth } from '$lib/server/auth/types';

const APP_ORIGIN = 'https://images.example.test';
const CSRF_TOKEN = 'c'.repeat(43);
const MODEL_ID = 'gpt-image-admin-test';
const USER_ID = '33333333-3333-4333-8333-333333333333';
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

function auth(role: 1 | 10 | 100): RequestAuth {
	return {
		csrfToken: CSRF_TOKEN,
		kind: 'authenticated',
		refreshCookie: false,
		sessionExpiresAt: new Date('2026-07-18T18:00:00Z'),
		sessionId: crypto.randomUUID(),
		storage: { quotaBytes: 1, reservedBytes: 0, resultBytes: 0, temporaryBytes: 0, unlimited: false },
		user: { id: crypto.randomUUID(), newApiUserId: 7, role, username: 'admin' }
	};
}

function event(
	authValue: RequestAuth,
	request?: Request,
	url = `${APP_ORIGIN}/api/v1/admin/settings`,
	params: Record<string, string> = {}
) {
	return {
		locals: { auth: authValue, requestId: 'req_admin_route' },
		params,
		request,
		url: new URL(url)
	};
}

beforeEach(() => {
	runtimeMocks.getAdminRuntime.mockReset();
	configMocks.getConfig.mockReset().mockReturnValue({ appOrigin: APP_ORIGIN });
});

describe('admin routes', () => {
	it('uses the authenticated role for settings reads', async () => {
		const getSettingsService = vi.fn().mockResolvedValue({ settings: { default_quota_bytes: 5 } });
		runtimeMocks.getAdminRuntime.mockReturnValue({ service: { getSettings: getSettingsService } });
		const response = await getSettings(event(auth(10)) as never);
		expect(response.status).toBe(200);
		expect(getSettingsService).toHaveBeenCalledWith(10);
	});

	it('passes the authenticated role to the settings service', async () => {
		const updateSettings = vi.fn().mockResolvedValue({ settings: {} });
		runtimeMocks.getAdminRuntime.mockReturnValue({ service: { updateSettings } });
		const request = new Request(`${APP_ORIGIN}/api/v1/admin/settings`, {
			body: JSON.stringify({ generation_service_paused: true }),
			headers: { 'Content-Type': 'application/json', Origin: APP_ORIGIN, 'X-CSRF-Token': CSRF_TOKEN },
			method: 'PATCH'
		});
		const response = await patchSettings(event(auth(10), request) as never);
		expect(response.status).toBe(200);
		expect(updateSettings).toHaveBeenCalledWith(expect.objectContaining({ role: 10 }));
	});

	it('exposes only workbench visibility settings to an authenticated user', async () => {
		const result = {
			settings: {
				workbench_show_custom_dimensions: false,
				workbench_show_quality: false,
				workbench_show_resolution: false
			}
		};
		const getWorkbenchSettingsService = vi.fn().mockResolvedValue(result);
		runtimeMocks.getAdminRuntime.mockReturnValue({
			service: { getWorkbenchSettings: getWorkbenchSettingsService }
		});
		const response = await getWorkbenchSettings(
			event(auth(1), undefined, `${APP_ORIGIN}/api/v1/workbench/settings`) as never
		);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual(result);
		expect(getWorkbenchSettingsService).toHaveBeenCalledOnce();
	});

	it('rejects anonymous and parameterized workbench settings reads', async () => {
		const getWorkbenchSettingsService = vi.fn();
		runtimeMocks.getAdminRuntime.mockReturnValue({
			service: { getWorkbenchSettings: getWorkbenchSettingsService }
		});
		const anonymous = await getWorkbenchSettings(
			event(
				{ clearCookie: false, kind: 'anonymous' },
				undefined,
				`${APP_ORIGIN}/api/v1/workbench/settings`
			) as never
		);
		expect(anonymous.status).toBe(401);

		const parameterized = await getWorkbenchSettings(
			event(auth(1), undefined, `${APP_ORIGIN}/api/v1/workbench/settings?scope=all`) as never
		);
		expect(parameterized.status).toBe(400);
		expect(getWorkbenchSettingsService).not.toHaveBeenCalled();
	});

	it('keeps integration addresses behind exact SUPER_ADMIN authorization', async () => {
		const getIntegration = vi.fn().mockResolvedValue({ candidate_version: 1 });
		const updateIntegration = vi.fn().mockResolvedValue({ candidate_version: 2 });
		runtimeMocks.getAdminRuntime.mockReturnValue({
			service: { getIntegrationAddresses: getIntegration, updateIntegrationAddresses: updateIntegration }
		});
		const denied = await getIntegrationAddresses(
			event(auth(10), undefined, `${APP_ORIGIN}/api/v1/admin/integration/addresses`) as never
		);
		expect(denied.status).toBe(403);
		expect(getIntegration).not.toHaveBeenCalled();

		const request = new Request(`${APP_ORIGIN}/api/v1/admin/integration/addresses`, {
			body: JSON.stringify({
				expected_candidate_version: 1,
				new_api_public_url: 'http://10.0.0.2:3000',
				new_api_web_url: 'http://10.0.0.2:3000',
				new_api_worker_url: 'http://10.0.0.2:3000'
			}),
			headers: { 'Content-Type': 'application/json', Origin: APP_ORIGIN, 'X-CSRF-Token': CSRF_TOKEN },
			method: 'PUT'
		});
		const accepted = await putIntegrationAddresses(event(auth(100), request, request.url) as never);
		expect(accepted.status).toBe(200);
		expect(updateIntegration).toHaveBeenCalledWith(expect.objectContaining({ role: 100 }));
	});

	it('requires exact origin and CSRF on model and quota writes', async () => {
		const put = vi.fn();
		runtimeMocks.getAdminRuntime.mockReturnValue({ service: { updateUserQuota: put } });
		const request = new Request(`${APP_ORIGIN}/api/v1/admin/users/${USER_ID}/quota`, {
			body: JSON.stringify({ mode: 'unlimited' }),
			headers: { 'Content-Type': 'application/json', Origin: 'https://attacker.example', 'X-CSRF-Token': CSRF_TOKEN },
			method: 'PUT'
		});
		const response = await putQuota(event(auth(10), request, request.url) as never);
		expect(response.status).toBe(403);
		expect(put).not.toHaveBeenCalled();
	});

	it('exposes model metadata only to administrators', async () => {
		const listModels = vi.fn().mockResolvedValue({ catalog_version: 7, models: [] });
		runtimeMocks.getAdminRuntime.mockReturnValue({ service: { listModels } });
		const response = await getModels(event(auth(100), undefined, `${APP_ORIGIN}/api/v1/admin/models`) as never);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ catalog_version: 7, models: [] });
	});

	it('creates a complete model as ADMIN with exact origin and CSRF', async () => {
		const result = {
			catalog_version: 8,
			model: { enabled: false, model_id: MODEL_ID }
		};
		const createModel = vi.fn().mockResolvedValue(result);
		runtimeMocks.getAdminRuntime.mockReturnValue({ service: { createModel } });
		const request = new Request(`${APP_ORIGIN}/api/v1/admin/models`, {
			body: JSON.stringify({
				capabilities: MODEL_CAPABILITIES,
				display_name: 'Admin test model',
				enabled: false,
				expected_catalog_version: 7,
				model_id: MODEL_ID,
				reservation_bytes_per_output: 50_000_000
			}),
			headers: {
				'Content-Type': 'application/json',
				Origin: APP_ORIGIN,
				'X-CSRF-Token': CSRF_TOKEN
			},
			method: 'POST'
		});

		const response = await postModel(
			event(auth(10), request, request.url) as never
		);
		expect(response.status).toBe(201);
		expect(await response.json()).toEqual(result);
		expect(createModel).toHaveBeenCalledWith(
			expect.objectContaining({
				actorId: expect.any(String),
				model: expect.objectContaining({ enabled: false, expected_catalog_version: 7 }),
				requestId: 'req_admin_route',
				role: 10
			})
		);
	});

	it('rejects USER model creation and rejects a forged model write origin', async () => {
		const createModel = vi.fn();
		runtimeMocks.getAdminRuntime.mockReturnValue({ service: { createModel } });
		const body = JSON.stringify({
			capabilities: MODEL_CAPABILITIES,
			display_name: 'Denied model',
			enabled: true,
			expected_catalog_version: 0,
			model_id: MODEL_ID,
			reservation_bytes_per_output: 1
		});
		const userRequest = new Request(`${APP_ORIGIN}/api/v1/admin/models`, {
			body,
			headers: { 'Content-Type': 'application/json', Origin: APP_ORIGIN, 'X-CSRF-Token': CSRF_TOKEN },
			method: 'POST'
		});
		expect((await postModel(event(auth(1), userRequest, userRequest.url) as never)).status).toBe(403);

		const forgedRequest = new Request(`${APP_ORIGIN}/api/v1/admin/models`, {
			body,
			headers: {
				'Content-Type': 'application/json',
				Origin: 'https://attacker.example',
				'X-CSRF-Token': CSRF_TOKEN
			},
			method: 'POST'
		});
		expect((await postModel(event(auth(100), forgedRequest, forgedRequest.url) as never)).status).toBe(403);
		expect(createModel).not.toHaveBeenCalled();
	});

	it('passes PATCH catalog CAS metadata and exposes a stable conflict code', async () => {
		const updateModel = vi.fn().mockResolvedValue({
			catalog_version: 9,
			model: { enabled: true, model_id: MODEL_ID }
		});
		runtimeMocks.getAdminRuntime.mockReturnValue({ service: { updateModel } });
		const url = `${APP_ORIGIN}/api/v1/admin/models/${MODEL_ID}`;
		const request = new Request(url, {
			body: JSON.stringify({ enabled: true, expected_catalog_version: 8 }),
			headers: { 'Content-Type': 'application/json', Origin: APP_ORIGIN, 'X-CSRF-Token': CSRF_TOKEN },
			method: 'PATCH'
		});
		const response = await patchModel(event(auth(100), request, url, { model_id: MODEL_ID }) as never);
		expect(response.status).toBe(200);
		expect(updateModel).toHaveBeenCalledWith(
			expect.objectContaining({ modelId: MODEL_ID, patch: { enabled: true, expected_catalog_version: 8 }, role: 100 })
		);

		updateModel.mockRejectedValueOnce(new AppError('MODEL_CATALOG_VERSION_CONFLICT', '', 409));
		const conflictRequest = new Request(url, {
			body: JSON.stringify({ enabled: false, expected_catalog_version: 8 }),
			headers: { 'Content-Type': 'application/json', Origin: APP_ORIGIN, 'X-CSRF-Token': CSRF_TOKEN },
			method: 'PATCH'
		});
		const conflict = await patchModel(
			event(auth(100), conflictRequest, url, { model_id: MODEL_ID }) as never
		);
		expect(conflict.status).toBe(409);
		expect((await conflict.json()).error.code).toBe('MODEL_CATALOG_VERSION_CONFLICT');
	});
});
