import { describe, expect, it, vi } from 'vitest';
import type { Cookies } from '@sveltejs/kit';

import {
	clearSessionCookie,
	clearSsoStateCookie,
	SESSION_COOKIE,
	setSessionCookie,
	setSsoStateCookie,
	SSO_STATE_COOKIE
} from '$lib/server/auth/cookies';

function cookieMock() {
	return {
		delete: vi.fn(),
		get: vi.fn(),
		getAll: vi.fn(),
		serialize: vi.fn(),
		set: vi.fn()
	} as unknown as Cookies & { delete: ReturnType<typeof vi.fn>; set: ReturnType<typeof vi.fn> };
}

describe('authentication cookies', () => {
	it('sets host-only secure HttpOnly Lax cookies with a root path', () => {
		const cookies = cookieMock();
		const expires = new Date('2026-07-16T18:00:00Z');
		setSessionCookie(cookies, 'token', expires);
		setSsoStateCookie(cookies, 'state');

		expect(cookies.set).toHaveBeenNthCalledWith(
			1,
			SESSION_COOKIE,
			'token',
			expect.objectContaining({
				expires,
				httpOnly: true,
				path: '/',
				sameSite: 'lax',
				secure: true
			})
		);
		expect(cookies.set).toHaveBeenNthCalledWith(
			2,
			SSO_STATE_COOKIE,
			'state',
			expect.objectContaining({ httpOnly: true, maxAge: 120, path: '/', sameSite: 'lax', secure: true })
		);
	});

	it('deletes both cookies with the exact root security attributes', () => {
		const cookies = cookieMock();
		clearSessionCookie(cookies);
		clearSsoStateCookie(cookies);
		expect(cookies.delete).toHaveBeenCalledTimes(2);
		for (const [, options] of cookies.delete.mock.calls) {
			expect(options).toMatchObject({ httpOnly: true, path: '/', sameSite: 'lax', secure: true });
		}
	});
});
