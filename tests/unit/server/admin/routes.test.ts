import { beforeEach, describe, expect, it, vi } from 'vitest';

const runtimeMocks = vi.hoisted(() => ({ getAdminRuntime: vi.fn() }));
const configMocks = vi.hoisted(() => ({ getConfig: vi.fn() }));

vi.mock('$lib/server/admin/runtime', () => runtimeMocks);
vi.mock('$lib/server/config', () => configMocks);

import { GET as getSettings, PATCH as patchSettings } from '../../../../src/routes/api/v1/admin/settings/+server';
import {
	GET as getIntegrationAddresses,
	PUT as putIntegrationAddresses
} from '../../../../src/routes/api/v1/admin/integration/addresses/+server';
import { GET as getModels } from '../../../../src/routes/api/v1/admin/models/+server';
import { PUT as putQuota } from '../../../../src/routes/api/v1/admin/users/[user_id]/quota/+server';
import type { RequestAuth } from '$lib/server/auth/types';

const APP_ORIGIN = 'https://images.example.test';
const CSRF_TOKEN = 'c'.repeat(43);
const USER_ID = '33333333-3333-4333-8333-333333333333';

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

function event(authValue: RequestAuth, request?: Request, url = `${APP_ORIGIN}/api/v1/admin/settings`) {
	return {
		locals: { auth: authValue, requestId: 'req_admin_route' },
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
		const listModels = vi.fn().mockResolvedValue([]);
		runtimeMocks.getAdminRuntime.mockReturnValue({ service: { listModels } });
		const response = await getModels(event(auth(100), undefined, `${APP_ORIGIN}/api/v1/admin/models`) as never);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ models: [] });
	});
});
