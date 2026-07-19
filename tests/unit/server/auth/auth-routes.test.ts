import { beforeEach, describe, expect, it, vi } from 'vitest';

interface TestConfig {
	appOrigin?: string;
	logLevel: string;
}

const configMocks = vi.hoisted(() => ({
	getConfig: vi.fn<() => TestConfig>(() => ({
		appOrigin: 'https://images.example.test',
		logLevel: 'silent'
	}))
}));
const runtimeMocks = vi.hoisted(() => ({ getAuthRuntime: vi.fn() }));
const integrationRuntimeMocks = vi.hoisted(() => ({ getIntegrationRuntime: vi.fn() }));
vi.mock('$lib/server/config', () => configMocks);
vi.mock('$lib/server/auth/runtime', () => runtimeMocks);
vi.mock('$lib/server/integration/runtime', () => integrationRuntimeMocks);

import { GET as startSso } from '../../../../src/routes/auth/start/+server';
import { GET as callbackSso } from '../../../../src/routes/auth/callback/+server';
import { GET as linkedLogout } from '../../../../src/routes/auth/logout/+server';
import { GET as authLogin } from '../../../../src/routes/auth/login/+server';
import { POST as apiLogout } from '../../../../src/routes/api/v1/auth/logout/+server';
import { deriveCsrfToken } from '$lib/server/auth/csrf';
import type { AuthenticatedRequestAuth, RequestAuth } from '$lib/server/auth/types';

const appOrigin = 'https://images.example.test';
const requestValue = 'r'.repeat(43);
const state = 's'.repeat(43);
const ticket = 't'.repeat(43);
const sessionToken = Buffer.alloc(32, 1).toString('base64url');

function cookieJar(values: Record<string, string> = {}) {
	return {
		delete: vi.fn((name: string) => delete values[name]),
		get: vi.fn((name: string) => values[name]),
		getAll: vi.fn(),
		serialize: vi.fn(),
		set: vi.fn((name: string, value: string) => {
			values[name] = value;
		})
	};
}

function locals(auth: RequestAuth = { clearCookie: false, kind: 'anonymous' }) {
	return { auth, requestId: 'req_auth_route' };
}

beforeEach(() => {
	configMocks.getConfig.mockReset();
	configMocks.getConfig.mockReturnValue({ appOrigin, logLevel: 'silent' });
	runtimeMocks.getAuthRuntime.mockReset();
	integrationRuntimeMocks.getIntegrationRuntime.mockReset();
});

describe('New API login entry route', () => {
	it('redirects only to the confirmed public New API origin', async () => {
		const repository = {
			getCurrentConfiguration: vi.fn().mockResolvedValue({
				availability: 'available',
				publicUrl: 'https://new-api.example.test',
				webUrl: 'http://172.18.0.7:3000',
				workerUrl: 'http://172.18.0.8:3000'
			})
		};
		integrationRuntimeMocks.getIntegrationRuntime.mockReturnValue({ repository });

		const response = await authLogin({
			locals: locals(),
			url: new URL(`${appOrigin}/auth/login`)
		} as never);

		expect(response.status).toBe(303);
		expect(response.headers.get('Location')).toBe(
			'https://new-api.example.test/api/image-sso/authorize'
		);
		expect(response.headers.get('Location')).not.toContain('172.18.0.7');
		expect(response.headers.get('Location')).not.toContain('172.18.0.8');
		expect(repository.getCurrentConfiguration).toHaveBeenCalledOnce();
	});

	it('supports private HTTP public origins used by isolated test deployments', async () => {
		const repository = {
			getCurrentConfiguration: vi.fn().mockResolvedValue({
				availability: 'available',
				publicUrl: 'http://10.121.0.244:3444',
				webUrl: 'http://172.18.0.7:3000',
				workerUrl: 'http://172.18.0.8:3000'
			})
		};
		integrationRuntimeMocks.getIntegrationRuntime.mockReturnValue({ repository });

		const response = await authLogin({
			locals: locals(),
			url: new URL(`${appOrigin}/auth/login`)
		} as never);

		expect(response.status).toBe(303);
		expect(response.headers.get('Location')).toBe(
			'http://10.121.0.244:3444/api/image-sso/authorize'
		);
	});

	it('still uses the confirmed public origin while an integration probe is unavailable', async () => {
		const repository = {
			getCurrentConfiguration: vi.fn().mockResolvedValue({
				availability: 'unavailable',
				publicUrl: 'https://new-api.example.test',
				webUrl: 'http://172.18.0.7:3000',
				workerUrl: 'http://172.18.0.8:3000'
			})
		};
		integrationRuntimeMocks.getIntegrationRuntime.mockReturnValue({ repository });

		const response = await authLogin({
			locals: locals(),
			url: new URL(`${appOrigin}/auth/login`)
		} as never);

		expect(response.status).toBe(303);
		expect(response.headers.get('Location')).toBe(
			'https://new-api.example.test/api/image-sso/authorize'
		);
	});

	it('fails closed when no confirmed configuration is available', async () => {
		const repository = { getCurrentConfiguration: vi.fn().mockResolvedValue(undefined) };
		integrationRuntimeMocks.getIntegrationRuntime.mockReturnValue({ repository });

		const response = await authLogin({
			locals: locals(),
			url: new URL(`${appOrigin}/auth/login`)
		} as never);

		expect(response.status).toBe(303);
		expect(response.headers.get('Location')).toBe('/auth/error');
	});

	it('does not accept a caller-supplied redirect query', async () => {
		const repository = { getCurrentConfiguration: vi.fn() };
		integrationRuntimeMocks.getIntegrationRuntime.mockReturnValue({ repository });

		const response = await authLogin({
			locals: locals(),
			url: new URL(`${appOrigin}/auth/login?return_to=https://attacker.example`)
		} as never);

		expect(response.status).toBe(303);
		expect(response.headers.get('Location')).toBe('/auth/error');
		expect(repository.getCurrentConfiguration).not.toHaveBeenCalled();
	});
});

describe('SSO HTTP routes', () => {
	it('sets state and redirects only after prepare succeeds', async () => {
		const cookies = cookieJar();
		const sso = {
			start: vi.fn().mockResolvedValue({
				authorizeUrl: `https://api.example.test/api/image-sso/authorize?request=${requestValue}&state=${state}`,
				state
			})
		};
		runtimeMocks.getAuthRuntime.mockReturnValue({ sso });
		const response = await startSso({
			cookies,
			locals: locals(),
			url: new URL(`${appOrigin}/auth/start?request=${requestValue}`)
		} as never);

		expect(response.status).toBe(303);
		expect(response.headers.get('Location')).toContain('https://api.example.test/api/image-sso/authorize');
		expect(cookies.set).toHaveBeenCalledWith(
			'__Host-gpt_images_sso_state',
			state,
			expect.objectContaining({ httpOnly: true, maxAge: 120, secure: true })
		);
	});

	it('rejects duplicate start parameters without calling the identity service', async () => {
		const cookies = cookieJar();
		const start = vi.fn();
		runtimeMocks.getAuthRuntime.mockReturnValue({ sso: { start } });
		const response = await startSso({
			cookies,
			locals: locals(),
			url: new URL(`${appOrigin}/auth/start?request=${requestValue}&request=${requestValue}`)
		} as never);
		expect(response.status).toBe(303);
		expect(response.headers.get('Location')).toBe('/auth/error');
		expect(start).not.toHaveBeenCalled();
		expect(cookies.set).not.toHaveBeenCalled();
	});

	it('always clears state and strips callback secrets from the failure URL', async () => {
		const cookies = cookieJar({ __Host_gpt_images_sso_state: state });
		cookies.get.mockReturnValue(state);
		const callback = vi.fn().mockRejectedValue(new Error('state mismatch'));
		runtimeMocks.getAuthRuntime.mockReturnValue({ sso: { callback } });
		const response = await callbackSso({
			cookies,
			locals: locals(),
			url: new URL(`${appOrigin}/auth/callback?ticket=${ticket}&state=${state}`)
		} as never);

		expect(cookies.delete).toHaveBeenCalledWith(
			'__Host-gpt_images_sso_state',
			expect.objectContaining({ path: '/', secure: true })
		);
		expect(response.status).toBe(303);
		expect(response.headers.get('Location')).toBe('/auth/error');
		expect(response.headers.get('Location')).not.toContain(ticket);
	});

	it('sets an independent session and redirects to a ticket-free URL on success', async () => {
		const cookies = cookieJar();
		cookies.get.mockReturnValue(state);
		const expiresAt = new Date('2026-07-16T18:00:00Z');
		runtimeMocks.getAuthRuntime.mockReturnValue({
			sso: {
				callback: vi.fn().mockResolvedValue({
					auth: { sessionExpiresAt: expiresAt },
					token: sessionToken
				})
			}
		});
		const response = await callbackSso({
			cookies,
			locals: locals(),
			url: new URL(`${appOrigin}/auth/callback?ticket=${ticket}&state=${state}`)
		} as never);
		expect(response.headers.get('Location')).toBe('/');
		expect(cookies.set).toHaveBeenCalledWith(
			'__Host-gpt_images_session',
			sessionToken,
			expect.objectContaining({ expires: expiresAt, secure: true })
		);
	});
});

describe('logout HTTP routes', () => {
	function authenticated(): AuthenticatedRequestAuth {
		return {
			csrfToken: deriveCsrfToken(sessionToken),
			kind: 'authenticated',
			refreshCookie: false,
			sessionExpiresAt: new Date('2026-07-16T18:00:00Z'),
			sessionId: crypto.randomUUID(),
			storage: { quotaBytes: 1, reservedBytes: 0, resultBytes: 0, temporaryBytes: 0, unlimited: false },
			user: { id: crypto.randomUUID(), newApiUserId: 7, role: 1, username: 'user' }
		};
	}

	it('requires exact Origin and CSRF before revoking a cookie session', async () => {
		const sessions = { logout: vi.fn() };
		runtimeMocks.getAuthRuntime.mockReturnValue({ config: { appOrigin }, sessions });
		const auth = authenticated();
		const invalidHeaders: Array<Record<string, string>> = [
			{ Origin: appOrigin },
			{ Origin: 'https://attacker.example', 'X-CSRF-Token': auth.csrfToken }
		];
		for (const headers of invalidHeaders) {
			const response = await apiLogout({
				cookies: cookieJar({ __Host_gpt_images_session: sessionToken }),
				locals: locals(auth),
				request: new Request(`${appOrigin}/api/v1/auth/logout`, { headers, method: 'POST' })
			} as never);
			expect(response.status).toBe(403);
		}
		expect(runtimeMocks.getAuthRuntime).not.toHaveBeenCalled();
		expect(sessions.logout).not.toHaveBeenCalled();
	});

	it('revokes and clears the session idempotently with valid CSRF', async () => {
		const cookies = cookieJar();
		cookies.get.mockReturnValue(sessionToken);
		const sessions = { logout: vi.fn().mockResolvedValue(undefined) };
		runtimeMocks.getAuthRuntime.mockReturnValue({ config: { appOrigin }, sessions });
		const auth = authenticated();
		const response = await apiLogout({
			cookies,
			locals: locals(auth),
			request: new Request(`${appOrigin}/api/v1/auth/logout`, {
				headers: { Origin: appOrigin, 'X-CSRF-Token': auth.csrfToken },
				method: 'POST'
			})
		} as never);
		expect(response.status).toBe(204);
		expect(sessions.logout).toHaveBeenCalledWith(sessionToken);
		expect(cookies.delete).toHaveBeenCalled();
	});

	it('allows unavailable authentication to log out only from the exact Origin', async () => {
		const sessions = { logout: vi.fn().mockRejectedValue(new Error('database unavailable')) };
		runtimeMocks.getAuthRuntime.mockReturnValue({ config: { appOrigin }, sessions });
		const unavailable = { kind: 'unavailable' } as const;

		const invalidHeaders: Array<Record<string, string>> = [{}, { Origin: 'https://attacker.example' }];
		for (const headers of invalidHeaders) {
			const rejectedCookies = cookieJar({ '__Host-gpt_images_session': sessionToken });
			const rejected = await apiLogout({
				cookies: rejectedCookies,
				locals: locals(unavailable),
				request: new Request(`${appOrigin}/api/v1/auth/logout`, { headers, method: 'POST' })
			} as never);
			expect(rejected.status).toBe(403);
			expect(rejectedCookies.delete).not.toHaveBeenCalled();
		}
		expect(sessions.logout).not.toHaveBeenCalled();

		const cookies = cookieJar({ '__Host-gpt_images_session': sessionToken });
		for (let attempt = 0; attempt < 2; attempt += 1) {
			const response = await apiLogout({
				cookies,
				locals: locals(unavailable),
				request: new Request(`${appOrigin}/api/v1/auth/logout`, {
					headers: { Origin: appOrigin },
					method: 'POST'
				})
			} as never);
			expect(response.status).toBe(204);
		}
		expect(sessions.logout).toHaveBeenCalledTimes(2);
		expect(cookies.delete).toHaveBeenCalledTimes(2);
	});

	it('clears the cookie when the auth runtime factory is unavailable', async () => {
		const cookies = cookieJar({ '__Host-gpt_images_session': sessionToken });
		runtimeMocks.getAuthRuntime.mockImplementation(() => {
			throw new Error('database unavailable');
		});

		const response = await apiLogout({
			cookies,
			locals: locals({ kind: 'unavailable' }),
			request: new Request(`${appOrigin}/api/v1/auth/logout`, {
				headers: { Origin: appOrigin },
				method: 'POST'
			})
		} as never);

		expect(response.status).toBe(204);
		expect(runtimeMocks.getAuthRuntime).toHaveBeenCalledOnce();
		expect(cookies.delete).toHaveBeenCalledOnce();
	});

	it('does not clear the cookie when APP_ORIGIN is unavailable', async () => {
		const cookies = cookieJar({ '__Host-gpt_images_session': sessionToken });
		configMocks.getConfig.mockReturnValue({ appOrigin: undefined, logLevel: 'silent' });

		const response = await apiLogout({
			cookies,
			locals: locals({ kind: 'unavailable' }),
			request: new Request(`${appOrigin}/api/v1/auth/logout`, {
				headers: { Origin: appOrigin },
				method: 'POST'
			})
		} as never);

		expect(response.status).toBe(503);
		expect(runtimeMocks.getAuthRuntime).not.toHaveBeenCalled();
		expect(cookies.delete).not.toHaveBeenCalled();
	});

	it('linked logout only redirects to the persisted validated public origin', async () => {
		const cookies = cookieJar();
		cookies.get.mockReturnValue(sessionToken);
		const sessions = { logout: vi.fn().mockResolvedValue(undefined) };
		const repository = { getCurrentConfiguration: vi.fn().mockResolvedValue({
			availability: 'available',
			publicUrl: 'https://api.example.test',
			webUrl: 'http://172.18.0.7:3000',
			workerUrl: 'http://172.18.0.8:3000'
		}) };
		runtimeMocks.getAuthRuntime.mockReturnValue({ sessions });
		integrationRuntimeMocks.getIntegrationRuntime.mockReturnValue({ repository });

		const response = await linkedLogout({
			cookies,
			locals: locals(),
			url: new URL(`${appOrigin}/auth/logout`)
		} as never);
		expect(response.status).toBe(303);
		expect(response.headers.get('Location')).toBe('https://api.example.test/api/image-sso/logout');
		expect(sessions.logout).toHaveBeenCalledWith(sessionToken);

		const rejected = await linkedLogout({
			cookies,
			locals: locals(),
			url: new URL(`${appOrigin}/auth/logout?return_to=https://attacker.example`)
		} as never);
		expect(rejected.headers.get('Location')).toBe('/auth/error');
		expect(sessions.logout).toHaveBeenCalledTimes(2);
	});

	it('completes linked logout without redirecting back to New API', async () => {
		const { GET: completeLogout } = await import('../../../../src/routes/auth/logout/complete/+server');
		const cookies = cookieJar();
		cookies.get.mockReturnValue(sessionToken);
		const sessions = { logout: vi.fn().mockResolvedValue(undefined) };
		runtimeMocks.getAuthRuntime.mockReturnValue({ sessions });

		const response = await completeLogout({
			cookies,
			locals: locals(),
			url: new URL(`${appOrigin}/auth/logout/complete`)
		} as never);

		expect(response.status).toBe(303);
		expect(response.headers.get('Location')).toBe('/');
		expect(sessions.logout).toHaveBeenCalledWith(sessionToken);
		expect(cookies.delete).toHaveBeenCalled();
	});
});
