import { describe, expect, it } from 'vitest';

import {
	requireAdmin,
	requireAuthenticated,
	requireSuperAdmin,
	USER_ROLES
} from '$lib/server/auth/roles';
import type { AuthenticatedRequestAuth, RequestAuth, UserRole } from '$lib/server/auth/types';
import { AppError } from '$lib/server/errors';

function auth(role: UserRole): AuthenticatedRequestAuth {
	return {
		csrfToken: 'c'.repeat(43),
		kind: 'authenticated',
		refreshCookie: false,
		sessionExpiresAt: new Date(),
		sessionId: crypto.randomUUID(),
		storage: { quotaBytes: 1, reservedBytes: 0, resultBytes: 0, temporaryBytes: 0, unlimited: false },
		user: { id: crypto.randomUUID(), newApiUserId: 1, role, username: 'user' }
	};
}

describe('role authorization', () => {
	it('accepts USER, ADMIN and SUPER_ADMIN only at their documented boundaries', () => {
		expect(requireAuthenticated(auth(USER_ROLES.USER)).user.role).toBe(USER_ROLES.USER);
		expect(requireAdmin(auth(USER_ROLES.ADMIN)).user.role).toBe(USER_ROLES.ADMIN);
		expect(requireAdmin(auth(USER_ROLES.SUPER_ADMIN)).user.role).toBe(USER_ROLES.SUPER_ADMIN);
		expect(requireSuperAdmin(auth(USER_ROLES.SUPER_ADMIN)).user.role).toBe(USER_ROLES.SUPER_ADMIN);
		expect(() => requireAdmin(auth(USER_ROLES.USER))).toThrow(AppError);
		expect(() => requireSuperAdmin(auth(USER_ROLES.ADMIN))).toThrow(AppError);
	});

	it.each([
		[{ clearCookie: false, kind: 'anonymous' } as RequestAuth, 401],
		[{ kind: 'unavailable' } as RequestAuth, 503]
	])('maps non-authenticated states to the expected status', (value, status) => {
		try {
			requireAuthenticated(value);
			throw new Error('expected authorization failure');
		} catch (error) {
			expect(error).toBeInstanceOf(AppError);
			expect((error as AppError).status).toBe(status);
		}
	});
});
