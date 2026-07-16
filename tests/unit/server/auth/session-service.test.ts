import { describe, expect, it, vi } from 'vitest';

import { deriveCsrfToken, hashOpaqueToken } from '$lib/server/auth/csrf';
import { USER_ROLES } from '$lib/server/auth/roles';
import type { SessionRecord, SessionRepository } from '$lib/server/auth/session-repository';
import {
	SESSION_TTL_MS,
	SessionService,
	USER_REVERIFY_INTERVAL_MS
} from '$lib/server/auth/session-service';
import {
	NewApiIdentityRejectedError,
	NewApiUnavailableError
} from '$lib/server/new-api/web-client';

const token = Buffer.alloc(32, 1).toString('base64url');
const baseTime = new Date('2026-07-16T10:00:00Z');

function record(overrides: Partial<SessionRecord> = {}): SessionRecord {
	return {
		csrfHash: hashOpaqueToken(deriveCsrfToken(token)),
		expiresAt: new Date(baseTime.getTime() + SESSION_TTL_MS),
		lastVerifiedAt: baseTime,
		sessionId: crypto.randomUUID(),
		storage: { quotaBytes: 5_368_709_120, reservedBytes: 3, resultBytes: 1, temporaryBytes: 2, unlimited: false },
		user: {
			id: crypto.randomUUID(),
			newApiUserId: 7,
			role: USER_ROLES.SUPER_ADMIN,
			username: 'root'
		},
		...overrides
	};
}

function repositoryMock() {
	return {
		applyVerification: vi.fn(),
		create: vi.fn(),
		findByTokenHash: vi.fn(),
		getSetting: vi.fn(),
		revokeByTokenHash: vi.fn(),
		revokeUserSessions: vi.fn(),
		touch: vi.fn()
	};
}

describe('session service', () => {
	it('slides a valid session to eight hours from the latest request', async () => {
		const now = new Date(baseTime.getTime() + 60_000);
		const stored = record();
		const repository = repositoryMock();
		repository.findByTokenHash.mockResolvedValue(stored);
		repository.touch.mockResolvedValue(true);
		const verifier = { verifyUser: vi.fn() };
		const service = new SessionService(
			repository as unknown as SessionRepository,
			verifier,
			() => now
		);

		const result = await service.authenticate(token);
		expect(result.kind).toBe('authenticated');
		expect(repository.touch).toHaveBeenCalledWith(
			stored.sessionId,
			new Date(now.getTime() + SESSION_TTL_MS),
			now
		);
		expect(verifier.verifyUser).not.toHaveBeenCalled();
	});

	it('revalidates after five minutes and applies a role downgrade immediately', async () => {
		const now = new Date(baseTime.getTime() + USER_REVERIFY_INTERVAL_MS);
		const before = record();
		const after = record({
			expiresAt: new Date(now.getTime() + SESSION_TTL_MS),
			lastVerifiedAt: now,
			user: { ...before.user, role: USER_ROLES.ADMIN }
		});
		const repository = repositoryMock();
		repository.findByTokenHash.mockResolvedValueOnce(before).mockResolvedValueOnce(after);
		repository.applyVerification.mockResolvedValue(true);
		const verifier = {
			verifyUser: vi.fn().mockResolvedValue({
				id: before.user.newApiUserId,
				role: USER_ROLES.ADMIN,
				status: 1,
				username: before.user.username
			})
		};
		const service = new SessionService(
			repository as unknown as SessionRepository,
			verifier,
			() => now
		);

		const result = await service.authenticate(token);
		expect(result.kind === 'authenticated' && result.user.role).toBe(USER_ROLES.ADMIN);
		expect(repository.applyVerification).toHaveBeenCalledOnce();
	});

	it('revokes all sessions when New API rejects a disabled or deleted user', async () => {
		const now = new Date(baseTime.getTime() + USER_REVERIFY_INTERVAL_MS);
		const stored = record();
		const repository = repositoryMock();
		repository.findByTokenHash.mockResolvedValue(stored);
		const verifier = { verifyUser: vi.fn().mockRejectedValue(new NewApiIdentityRejectedError()) };
		const service = new SessionService(
			repository as unknown as SessionRepository,
			verifier,
			() => now
		);

		await expect(service.authenticate(token)).resolves.toEqual({ clearCookie: true, kind: 'anonymous' });
		expect(repository.revokeUserSessions).toHaveBeenCalledWith(stored.user.id, now);
	});

	it('fails closed without revoking when New API is temporarily unavailable', async () => {
		const now = new Date(baseTime.getTime() + USER_REVERIFY_INTERVAL_MS);
		const repository = repositoryMock();
		repository.findByTokenHash.mockResolvedValue(record());
		const verifier = { verifyUser: vi.fn().mockRejectedValue(new NewApiUnavailableError()) };
		const service = new SessionService(
			repository as unknown as SessionRepository,
			verifier,
			() => now
		);

		await expect(service.authenticate(token)).resolves.toEqual({ kind: 'unavailable' });
		expect(repository.revokeUserSessions).not.toHaveBeenCalled();
		expect(repository.touch).not.toHaveBeenCalled();
	});

	it('rejects malformed and expired tokens without calling New API', async () => {
		const repository = repositoryMock();
		repository.findByTokenHash.mockResolvedValue(undefined);
		const verifier = { verifyUser: vi.fn() };
		const service = new SessionService(repository as unknown as SessionRepository, verifier);

		await expect(service.authenticate('malformed')).resolves.toEqual({ clearCookie: true, kind: 'anonymous' });
		await expect(service.authenticate(token)).resolves.toEqual({ clearCookie: true, kind: 'anonymous' });
		expect(verifier.verifyUser).not.toHaveBeenCalled();
	});

	it('creates only token/CSRF hashes and supports idempotent logout', async () => {
		const repository = repositoryMock();
		let persistedTokenHash: Buffer | undefined;
		repository.create.mockImplementation(async (_user, session) => {
			persistedTokenHash = Buffer.from(session.tokenHash);
			return record({ csrfHash: Buffer.from(session.csrfHash), expiresAt: session.expiresAt });
		});
		const service = new SessionService(repository as unknown as SessionRepository, { verifyUser: vi.fn() }, () => baseTime);
		const created = await service.create({ id: 7, role: USER_ROLES.USER, status: 1, username: 'user' });

		expect(created.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(persistedTokenHash).toEqual(hashOpaqueToken(created.token));
		expect(persistedTokenHash?.toString('utf8')).not.toContain(created.token);

		let revokedHash: Buffer | undefined;
		repository.revokeByTokenHash.mockImplementation(async (value: Buffer) => {
			revokedHash = Buffer.from(value);
		});
		await service.logout(undefined);
		await service.logout('malformed');
		await service.logout(created.token);
		expect(repository.revokeByTokenHash).toHaveBeenCalledOnce();
		expect(revokedHash).toEqual(hashOpaqueToken(created.token));
	});
});
