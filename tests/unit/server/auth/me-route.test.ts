import { describe, expect, it } from 'vitest';

import { GET } from '../../../../src/routes/api/v1/me/+server';
import type { RequestAuth } from '$lib/server/auth/types';

function event(auth: RequestAuth) {
	return { locals: { auth, requestId: 'req_me' } } as never;
}

describe('GET /api/v1/me', () => {
	it.each([
		[{ clearCookie: false, kind: 'anonymous' } as RequestAuth, 401],
		[{ kind: 'unavailable' } as RequestAuth, 503]
	])('fails closed for protected auth state', async (auth, status) => {
		const response = await GET(event(auth));
		expect(response.status).toBe(status);
		expect(response.headers.get('Cache-Control')).toBe('no-store');
	});

	it('returns only current-user, CSRF, storage and expiry data', async () => {
		const response = await GET(
			event({
				csrfToken: 'c'.repeat(43),
				kind: 'authenticated',
				refreshCookie: true,
				sessionExpiresAt: new Date('2026-07-16T18:00:00Z'),
				sessionId: crypto.randomUUID(),
				storage: { quotaBytes: 5, reservedBytes: 3, resultBytes: 1, temporaryBytes: 2, unlimited: false },
				user: { id: crypto.randomUUID(), newApiUserId: 7, role: 1, username: 'user' }
			})
		);
		expect(response.status).toBe(200);
		expect(response.headers.get('Cache-Control')).toBe('no-store');
		expect(await response.json()).toMatchObject({
			csrf_token: 'c'.repeat(43),
			storage: { quota_bytes: 5, reserved_bytes: 3, temporary_bytes: 2, used_bytes: 1 },
			user: { new_api_user_id: 7, role: 1, username: 'user' }
		});
	});
});
