import { beforeEach, describe, expect, it, vi } from 'vitest';

const runtimeMocks = vi.hoisted(() => ({ getTokenRuntime: vi.fn() }));
vi.mock('$lib/server/token/runtime', () => runtimeMocks);

import { GET as listTokens } from '../../../../src/routes/api/v1/tokens/+server';
import { GET as listTokenModels } from '../../../../src/routes/api/v1/tokens/[token_id]/models/+server';
import type { RequestAuth } from '$lib/server/auth/types';
import { AppError } from '$lib/server/errors';

const appOrigin = 'https://images.example.test';

function authenticated(newApiUserId = 7): RequestAuth {
	return {
		csrfToken: 'c'.repeat(43),
		kind: 'authenticated',
		refreshCookie: false,
		sessionExpiresAt: new Date('2026-07-16T18:00:00Z'),
		sessionId: crypto.randomUUID(),
		storage: {
			quotaBytes: 5_368_709_120,
			reservedBytes: 0,
			resultBytes: 0,
			temporaryBytes: 0,
			unlimited: false
		},
		user: { id: crypto.randomUUID(), newApiUserId, role: 1, username: 'user' }
	};
}

function locals(auth: RequestAuth = authenticated()) {
	return { auth, requestId: 'req_token_route' };
}

beforeEach(() => {
	runtimeMocks.getTokenRuntime.mockReset();
});

describe('GET /api/v1/tokens', () => {
	it('derives user_id only from locals.auth and returns no-store metadata', async () => {
		const tokens = [
			{
				expires_at: null,
				id: 42,
				masked_key: 'sk-abcd**********wxyz',
				name: 'default',
				remaining_quota: 100,
				status: 'enabled',
				unlimited_quota: false
			}
		];
		const service = { listTokens: vi.fn().mockResolvedValue(tokens) };
		runtimeMocks.getTokenRuntime.mockReturnValue({ service });

		const response = await listTokens({
			locals: locals(authenticated(7)),
			url: new URL(`${appOrigin}/api/v1/tokens`)
		} as never);

		expect(response.status).toBe(200);
		expect(response.headers.get('Cache-Control')).toBe('no-store');
		expect(await response.json()).toEqual({ tokens });
		expect(service.listTokens).toHaveBeenCalledWith(7);
	});

	it('never accepts a browser-supplied user_id or any other query field', async () => {
		const service = { listTokens: vi.fn() };
		runtimeMocks.getTokenRuntime.mockReturnValue({ service });

		for (const query of ['?user_id=8', '?user_id=7&user_id=8', '?key=sk-canary-raw-key-1234567890']) {
			const response = await listTokens({
				locals: locals(authenticated(7)),
				url: new URL(`${appOrigin}/api/v1/tokens${query}`)
			} as never);
			expect(response.status).toBe(400);
			expect(response.headers.get('Cache-Control')).toBe('no-store');
			expect(await response.json()).toMatchObject({ error: { code: 'INVALID_REQUEST' } });
		}
		expect(service.listTokens).not.toHaveBeenCalled();
	});

	it.each([
		[{ clearCookie: false, kind: 'anonymous' } as RequestAuth, 401, 'AUTHENTICATION_REQUIRED'],
		[{ kind: 'unavailable' } as RequestAuth, 503, 'AUTH_SERVICE_UNAVAILABLE']
	])('fails closed for protected auth state', async (auth, status, code) => {
		const service = { listTokens: vi.fn() };
		runtimeMocks.getTokenRuntime.mockReturnValue({ service });
		const response = await listTokens({
			locals: locals(auth),
			url: new URL(`${appOrigin}/api/v1/tokens`)
		} as never);

		expect(response.status).toBe(status);
		expect(await response.json()).toMatchObject({ error: { code } });
		expect(service.listTokens).not.toHaveBeenCalled();
	});
});

describe('GET /api/v1/tokens/{token_id}/models', () => {
	it('uses the canonical integer Token ID and authenticated New API owner', async () => {
		const models = [
			{
				capabilities: {
					max_reference_images: 0,
					modes: ['generation'],
					n: { default: 1, max: 4, min: 1 },
					schema_version: 1,
					supports_mask: false
				},
				display_name: 'GPT Image',
				id: 'gpt-image-1',
				reservation_bytes_per_output: 52_428_800
			}
		];
		const service = { listModels: vi.fn().mockResolvedValue(models) };
		runtimeMocks.getTokenRuntime.mockReturnValue({ service });

		const response = await listTokenModels({
			locals: locals(authenticated(7)),
			params: { token_id: '42' },
			url: new URL(`${appOrigin}/api/v1/tokens/42/models`)
		} as never);

		expect(response.status).toBe(200);
		expect(response.headers.get('Cache-Control')).toBe('no-store');
		expect(await response.json()).toEqual({ models });
		expect(service.listModels).toHaveBeenCalledWith(7, 42);
	});

	it.each(['0', '-1', '01', '1.0', '9007199254740992', '1e3', '42/../43'])('rejects non-canonical Token ID %s before lookup', async (tokenId) => {
		const service = { listModels: vi.fn() };
		runtimeMocks.getTokenRuntime.mockReturnValue({ service });
		const response = await listTokenModels({
			locals: locals(),
			params: { token_id: tokenId },
			url: new URL(`${appOrigin}/api/v1/tokens/${encodeURIComponent(tokenId)}/models`)
		} as never);

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ error: { code: 'INVALID_REQUEST' } });
		expect(service.listModels).not.toHaveBeenCalled();
	});

	it('rejects browser user_id before the object lookup', async () => {
		const service = { listModels: vi.fn() };
		runtimeMocks.getTokenRuntime.mockReturnValue({ service });
		const response = await listTokenModels({
			locals: locals(authenticated(7)),
			params: { token_id: '42' },
			url: new URL(`${appOrigin}/api/v1/tokens/42/models?user_id=8`)
		} as never);

		expect(response.status).toBe(400);
		expect(service.listModels).not.toHaveBeenCalled();
	});

	it.each([
		new AppError('TOKEN_NOT_FOUND', 'foreign Token', 404),
		new AppError('TOKEN_NOT_FOUND', 'disabled Token', 404)
	])('returns the same non-enumerable 404 for foreign or unusable Token objects', async (error) => {
		const service = { listModels: vi.fn().mockRejectedValue(error) };
		runtimeMocks.getTokenRuntime.mockReturnValue({ service });
		const response = await listTokenModels({
			locals: locals(authenticated(7)),
			params: { token_id: '42' },
			url: new URL(`${appOrigin}/api/v1/tokens/42/models`)
		} as never);

		expect(response.status).toBe(404);
		expect(response.headers.get('Cache-Control')).toBe('no-store');
		expect(await response.json()).toEqual({
			error: {
				code: 'TOKEN_NOT_FOUND',
				details: {},
				message: '所选密钥不存在或不可用。',
				request_id: 'req_token_route'
			}
		});
	});
});
