import { randomBytes } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it, type Mock, vi } from 'vitest';
import type { Pool } from 'pg';

import { deriveCsrfToken } from '../../../src/lib/server/auth/csrf';
import { requireSuperAdmin, USER_ROLES } from '../../../src/lib/server/auth/roles';
import {
	SessionCreationRejectedError,
	SessionRepository
} from '../../../src/lib/server/auth/session-repository';
import {
	SESSION_TTL_MS,
	SessionService
} from '../../../src/lib/server/auth/session-service';
import {
	NewApiIdentityRejectedError,
	NewApiSessionBindingRejectedError,
	NewApiUnavailableError,
	type NewApiSsoIdentity,
	type NewApiUser
} from '../../../src/lib/server/new-api/web-client';
import {
	closeDbPool,
	createDbPool,
	runMigrations
} from '../../../src/lib/server/db/index';

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
type VerifyUserMock = Mock<(userId: number, sessionBinding: string) => Promise<NewApiUser>>;

describe('session PostgreSQL integration', () => {
	it('requires TEST_DATABASE_URL; integration tests never silently skip', () => {
		if (!testDatabaseUrl) {
			throw new Error(
				'TEST_DATABASE_URL is required for auth integration tests (start the independent image PostgreSQL service first)'
			);
		}
	});

	if (!testDatabaseUrl) return;

	let pool: Pool;
	const createdUsers = new Set<string>();

	beforeAll(async () => {
		pool = createDbPool(testDatabaseUrl, { max: 3 });
		await runMigrations(pool, { migrationsDir: 'migrations' });
	});

	afterAll(async () => {
		for (const userId of createdUsers) {
			await pool.query('DELETE FROM user_sessions WHERE user_id = $1', [userId]);
			await pool.query('DELETE FROM user_profiles WHERE id = $1', [userId]);
		}
		await closeDbPool(pool);
	});

	function newApiUser(role: NewApiUser['role'] = USER_ROLES.USER): NewApiUser {
		return {
			id: Date.now() * 1_000 + Math.floor(Math.random() * 900),
			role,
			status: 1,
			username: `auth-${crypto.randomUUID()}`
		};
	}

	function identity(
		user: NewApiUser,
		issuedAt: Date,
		sessionBinding = randomBytes(32).toString('base64url')
	): NewApiSsoIdentity {
		return {
			issuedAt,
			sessionBinding,
			user
		};
	}

	async function createFixture(
		role: NewApiUser['role'] = USER_ROLES.USER,
		verifyUser?: VerifyUserMock
	) {
		let now = new Date('2026-07-16T10:00:00Z');
		const repository = new SessionRepository(pool);
		const externalUser = newApiUser(role);
		const verifier = verifyUser ?? vi.fn().mockResolvedValue(externalUser);
		verifier.mockResolvedValueOnce(externalUser);
		const service = new SessionService(repository, { verifyUser: verifier }, () => now);
		const ssoIdentity = identity(externalUser, now);
		const created = await service.create(ssoIdentity);
		createdUsers.add(created.auth.user.id);
		return {
			created,
			externalUser,
			sessionBinding: ssoIdentity.sessionBinding,
			repository,
			service,
			verifyUser: verifier,
			setNow(value: Date) {
				now = value;
			}
		};
	}

	it('stores token and CSRF only as SHA-256 digests and persists the server binding', async () => {
		const fixture = await createFixture();
		const result = await pool.query<{
			created_at: Date;
			csrf_hash: string;
			row_text: string;
			session_binding: string;
			token_hash: string;
		}>(
			`SELECT encode(token_hash, 'hex') AS token_hash,
			        encode(csrf_hash, 'hex') AS csrf_hash,
			        created_at,
			        session_binding,
			        to_jsonb(user_sessions)::text AS row_text
			 FROM user_sessions WHERE id = $1`,
			[fixture.created.auth.sessionId]
		);
		const row = result.rows[0];
		expect(row?.token_hash).toMatch(/^[0-9a-f]{64}$/);
		expect(row?.csrf_hash).toMatch(/^[0-9a-f]{64}$/);
		expect(row?.created_at).toEqual(new Date('2026-07-16T10:00:00Z'));
		expect(row?.session_binding).toBe(fixture.sessionBinding);
		expect(row?.row_text).not.toContain(fixture.created.token);
		expect(row?.row_text).not.toContain(fixture.created.auth.csrfToken);
		expect(fixture.created.auth.csrfToken).toBe(deriveCsrfToken(fixture.created.token));
	});

	it('allows repeated SSO from one New API session to create independent local sessions', async () => {
		const fixture = await createFixture();
		const repeated = await fixture.service.create(
			identity(
				fixture.externalUser,
				new Date('2026-07-16T10:00:01Z'),
				fixture.sessionBinding
			)
		);

		expect(repeated.auth.sessionId).not.toBe(fixture.created.auth.sessionId);
		expect(repeated.token).not.toBe(fixture.created.token);
		const stored = await pool.query<{ session_binding: string }>(
			'SELECT session_binding FROM user_sessions WHERE user_id = $1 ORDER BY created_at, id',
			[fixture.created.auth.user.id]
		);
		expect(stored.rows).toHaveLength(2);
		expect(stored.rows.every((row) => row.session_binding === fixture.sessionBinding)).toBe(true);
	});

	it('slides a session expiry to eight hours after activity', async () => {
		const fixture = await createFixture();
		const requestTime = new Date('2026-07-16T10:01:00Z');
		fixture.setNow(requestTime);
		const auth = await fixture.service.authenticate(fixture.created.token);
		const expected = new Date(requestTime.getTime() + SESSION_TTL_MS);
		expect(auth.kind === 'authenticated' && auth.sessionExpiresAt).toEqual(expected);

		const stored = await pool.query<{ expires_at: Date; last_seen_at: Date }>(
			'SELECT expires_at, last_seen_at FROM user_sessions WHERE id = $1',
			[fixture.created.auth.sessionId]
		);
		expect(stored.rows[0]?.expires_at).toEqual(expected);
		expect(stored.rows[0]?.last_seen_at).toEqual(requestTime);
	});

	it('applies SUPER_ADMIN to ADMIN downgrade at the five-minute revalidation boundary', async () => {
		const verifyUser = vi.fn();
		const fixture = await createFixture(USER_ROLES.SUPER_ADMIN, verifyUser);
		const requestTime = new Date('2026-07-16T10:05:00Z');
		fixture.setNow(requestTime);
		verifyUser.mockResolvedValue({ ...fixture.externalUser, role: USER_ROLES.ADMIN });

		const auth = await fixture.service.authenticate(fixture.created.token);
		expect(auth.kind === 'authenticated' && auth.user.role).toBe(USER_ROLES.ADMIN);
		expect(verifyUser).toHaveBeenCalledWith(fixture.externalUser.id, fixture.sessionBinding);
		expect(() => requireSuperAdmin(auth)).toThrow();
		const profile = await pool.query<{ role: number }>('SELECT role FROM user_profiles WHERE id = $1', [
			fixture.created.auth.user.id
		]);
		expect(profile.rows[0]?.role).toBe(USER_ROLES.ADMIN);
	});

	it('reloads profile role after a concurrent downgrade overtakes the fast touch path', async () => {
		const fixture = await createFixture(USER_ROLES.SUPER_ADMIN);
		let releaseTouch!: () => void;
		let markTouchStarted!: () => void;
		const touchStarted = new Promise<void>((resolve) => {
			markTouchStarted = resolve;
		});
		const touchRelease = new Promise<void>((resolve) => {
			releaseTouch = resolve;
		});
		const delayedRepository = {
			findByTokenHash: fixture.repository.findByTokenHash.bind(fixture.repository),
			revokeByTokenHash: fixture.repository.revokeByTokenHash.bind(fixture.repository),
			touch: async (...args: Parameters<SessionRepository['touch']>) => {
				markTouchStarted();
				await touchRelease;
				return fixture.repository.touch(...args);
			}
		};
		const fastService = new SessionService(
			delayedRepository as SessionRepository,
			{ verifyUser: vi.fn() },
			() => new Date('2026-07-16T10:01:00Z')
		);
		const fastAuthentication = fastService.authenticate(fixture.created.token);
		await touchStarted;

		const downgradeService = new SessionService(
			fixture.repository,
			{
				verifyUser: vi.fn().mockResolvedValue({
					...fixture.externalUser,
					role: USER_ROLES.ADMIN
				})
			},
			() => new Date('2026-07-16T10:05:00Z')
		);
		const downgraded = await downgradeService.authenticate(fixture.created.token);
		expect(downgraded.kind === 'authenticated' && downgraded.user.role).toBe(USER_ROLES.ADMIN);

		releaseTouch();
		const completedFastAuthentication = await fastAuthentication;
		expect(
			completedFastAuthentication.kind === 'authenticated' && completedFastAuthentication.user.role
		).toBe(USER_ROLES.ADMIN);
		expect(
			completedFastAuthentication.kind === 'authenticated' &&
				completedFastAuthentication.sessionExpiresAt
		).toEqual(new Date('2026-07-16T18:05:00Z'));
	});

	it('revokes only local sessions sharing a New API-rejected binding', async () => {
		const verifyUser = vi.fn();
		const fixture = await createFixture(USER_ROLES.USER, verifyUser);
		verifyUser.mockResolvedValue(fixture.externalUser);
		const second = await fixture.service.create(
			identity(
				fixture.externalUser,
				new Date('2026-07-16T10:00:01Z'),
				fixture.sessionBinding
			)
		);
		const otherBinding = await fixture.service.create(
			identity(fixture.externalUser, new Date('2026-07-16T10:00:02Z'))
		);
		verifyUser.mockRejectedValue(new NewApiSessionBindingRejectedError());
		fixture.setNow(new Date('2026-07-16T10:05:00Z'));
		await expect(fixture.service.authenticate(fixture.created.token)).resolves.toEqual({
			clearCookie: true,
			kind: 'anonymous'
		});

		const stored = await pool.query<{ id: string; revoked_at: Date | null }>(
			'SELECT id, revoked_at FROM user_sessions WHERE user_id = $1 ORDER BY id',
			[fixture.created.auth.user.id]
		);
		expect(stored.rows).toHaveLength(3);
		const byId = new Map(stored.rows.map((row) => [row.id, row.revoked_at]));
		expect(byId.get(fixture.created.auth.sessionId)).toEqual(new Date('2026-07-16T10:05:00Z'));
		expect(byId.get(second.auth.sessionId)).toEqual(new Date('2026-07-16T10:05:00Z'));
		expect(byId.get(otherBinding.auth.sessionId)).toBeNull();
	});

	it('revokes every local session when New API explicitly rejects the user identity', async () => {
		const verifyUser = vi.fn();
		const fixture = await createFixture(USER_ROLES.USER, verifyUser);
		verifyUser.mockResolvedValue(fixture.externalUser);
		await fixture.service.create(identity(fixture.externalUser, new Date('2026-07-16T10:00:01Z')));
		verifyUser.mockRejectedValue(new NewApiIdentityRejectedError());
		fixture.setNow(new Date('2026-07-16T10:05:00Z'));

		await expect(fixture.service.authenticate(fixture.created.token)).resolves.toEqual({
			clearCookie: true,
			kind: 'anonymous'
		});
		const stored = await pool.query<{ revoked_at: Date | null }>(
			'SELECT revoked_at FROM user_sessions WHERE user_id = $1',
			[fixture.created.auth.user.id]
		);
		expect(stored.rows).toHaveLength(2);
		expect(stored.rows.every((row) => row.revoked_at !== null)).toBe(true);
	});

	it('rejects an old creation fence when user rejection lands before commit', async () => {
		const fixture = await createFixture();
		const issuedAt = new Date('2026-07-16T10:00:01Z');
		fixture.setNow(issuedAt);
		const staleIdentity = identity(fixture.externalUser, issuedAt);
		const rejectedAt = new Date('2026-07-16T10:00:02Z');
		const fence = await fixture.repository.prepareSessionCreation(fixture.externalUser, issuedAt);

		await fixture.repository.revokeUserSessions(fixture.created.auth.user.id, rejectedAt);
		await expect(
			fixture.repository.create(
				fixture.externalUser,
				{
					csrfHash: randomBytes(32),
					expiresAt: new Date(issuedAt.getTime() + SESSION_TTL_MS),
					lastSeenAt: issuedAt,
					lastVerifiedAt: issuedAt,
					sessionBinding: staleIdentity.sessionBinding,
					tokenHash: randomBytes(32)
				},
				fence
			)
		).rejects.toBeInstanceOf(SessionCreationRejectedError);

		const activeSessions = await pool.query<{ count: string }>(
			'SELECT count(*)::text AS count FROM user_sessions WHERE user_id = $1 AND revoked_at IS NULL',
			[fixture.created.auth.user.id]
		);
		expect(activeSessions.rows[0]?.count).toBe('0');
		fixture.setNow(new Date('2026-07-16T10:00:03Z'));
		fixture.verifyUser.mockRejectedValue(new NewApiIdentityRejectedError());
		await expect(fixture.service.create(staleIdentity)).rejects.toBeInstanceOf(
			NewApiIdentityRejectedError
		);

		const reenabledAt = new Date('2026-07-16T10:00:04Z');
		fixture.setNow(reenabledAt);
		fixture.verifyUser.mockResolvedValue(fixture.externalUser);
		const reenabled = await fixture.service.create(identity(fixture.externalUser, reenabledAt));
		expect(reenabled.auth.user.id).toBe(fixture.created.auth.user.id);
	});

	it('rejects an old creation fence when binding rejection lands before commit', async () => {
		const fixture = await createFixture();
		const otherSessionBinding = randomBytes(32).toString('base64url');
		await fixture.service.create(
			identity(fixture.externalUser, new Date('2026-07-16T10:00:01Z'), otherSessionBinding)
		);
		const issuedAt = new Date('2026-07-16T10:00:02Z');
		fixture.setNow(issuedAt);
		const rejectedIdentity = identity(fixture.externalUser, issuedAt, fixture.sessionBinding);
		const rejectedAt = new Date('2026-07-16T10:00:03Z');
		const fence = await fixture.repository.prepareSessionCreation(fixture.externalUser, issuedAt);

		await fixture.repository.revokeBindingSessions(
			fixture.created.auth.user.id,
			fixture.sessionBinding,
			rejectedAt
		);
		await expect(
			fixture.repository.create(
				fixture.externalUser,
				{
					csrfHash: randomBytes(32),
					expiresAt: new Date(issuedAt.getTime() + SESSION_TTL_MS),
					lastSeenAt: issuedAt,
					lastVerifiedAt: issuedAt,
					sessionBinding: rejectedIdentity.sessionBinding,
					tokenHash: randomBytes(32)
				},
				fence
			)
		).rejects.toBeInstanceOf(SessionCreationRejectedError);

		const sessions = await pool.query<{ revoked_at: Date | null; session_binding: string }>(
			'SELECT session_binding, revoked_at FROM user_sessions WHERE user_id = $1',
			[fixture.created.auth.user.id]
		);
		expect(
			sessions.rows.filter((row) => row.session_binding === fixture.sessionBinding)
				.every((row) => row.revoked_at !== null)
		).toBe(true);
		expect(
			sessions.rows.find((row) => row.session_binding === otherSessionBinding)?.revoked_at
		).toBeNull();
		fixture.setNow(new Date('2026-07-16T10:00:04Z'));
		fixture.verifyUser.mockRejectedValue(new NewApiSessionBindingRejectedError());
		await expect(fixture.service.create(rejectedIdentity)).rejects.toBeInstanceOf(
			NewApiSessionBindingRejectedError
		);
	});

	it('uses fresh verification instead of an older elevated SSO response', async () => {
		const repository = new SessionRepository(pool);
		const externalUser = newApiUser(USER_ROLES.SUPER_ADMIN);
		const verifier = vi.fn().mockResolvedValue({ ...externalUser, role: USER_ROLES.ADMIN });
		const service = new SessionService(repository, { verifyUser: verifier }, () =>
			new Date('2026-07-16T10:03:00Z')
		);
		const newer = await service.create(
			identity({ ...externalUser, role: USER_ROLES.ADMIN }, new Date('2026-07-16T10:02:00Z'))
		);
		createdUsers.add(newer.auth.user.id);
		const stale = await service.create(identity(externalUser, new Date('2026-07-16T10:01:00Z')));

		expect(stale.auth.user.role).toBe(USER_ROLES.ADMIN);
		const profile = await pool.query<{ last_verified_at: Date; role: number }>(
			'SELECT role, last_verified_at FROM user_profiles WHERE id = $1',
			[newer.auth.user.id]
		);
		expect(profile.rows[0]).toEqual({
			last_verified_at: new Date('2026-07-16T10:03:00Z'),
			role: USER_ROLES.ADMIN
		});
	});

	it('invalidates a stale elevated SSO fence after a newer same-role verification', async () => {
		const fixture = await createFixture(USER_ROLES.ADMIN);
		const staleFence = await fixture.repository.prepareSessionCreation(
			fixture.externalUser,
			new Date('2026-07-16T10:00:30Z')
		);
		const confirmedAt = new Date('2026-07-16T10:01:00Z');
		const applied = await fixture.repository.applyVerification(
			fixture.created.auth.sessionId,
			fixture.created.auth.user.id,
			fixture.externalUser,
			new Date(confirmedAt.getTime() + SESSION_TTL_MS),
			confirmedAt
		);
		expect(applied).toBe(true);

		await expect(
			fixture.repository.create(
				{ ...fixture.externalUser, role: USER_ROLES.SUPER_ADMIN },
				{
					csrfHash: randomBytes(32),
					expiresAt: new Date(confirmedAt.getTime() + SESSION_TTL_MS),
					lastSeenAt: confirmedAt,
					lastVerifiedAt: new Date('2026-07-16T10:00:30Z'),
					sessionBinding: randomBytes(32).toString('base64url'),
					tokenHash: randomBytes(32)
				},
				staleFence
			)
		).rejects.toBeInstanceOf(SessionCreationRejectedError);

		const profile = await pool.query<{
			auth_version: string;
			last_verified_at: Date;
			role: number;
		}>(
			`SELECT auth_version::text, last_verified_at, role
			 FROM user_profiles WHERE id = $1`,
			[fixture.created.auth.user.id]
		);
		expect(profile.rows[0]).toEqual({
			auth_version: String(staleFence.authVersion + 1),
			last_verified_at: confirmedAt,
			role: USER_ROLES.ADMIN
		});
	});

	it('advances the SSO fence when a verified promotion is conservatively deferred', async () => {
		const fixture = await createFixture(USER_ROLES.USER);
		const observedAt = new Date('2026-07-16T10:00:30Z');
		const staleFence = await fixture.repository.prepareSessionCreation(
			fixture.externalUser,
			observedAt
		);
		const confirmedAt = new Date('2026-07-16T10:01:00Z');
		const applied = await fixture.repository.applyVerification(
			fixture.created.auth.sessionId,
			fixture.created.auth.user.id,
			{ ...fixture.externalUser, role: USER_ROLES.SUPER_ADMIN },
			new Date(confirmedAt.getTime() + SESSION_TTL_MS),
			confirmedAt
		);
		expect(applied).toBe(true);

		const profile = await pool.query<{
			auth_version: string;
			last_verified_at: Date;
			role: number;
		}>(
			`SELECT auth_version::text, last_verified_at, role
			 FROM user_profiles WHERE id = $1`,
			[fixture.created.auth.user.id]
		);
		expect(profile.rows[0]).toEqual({
			auth_version: String(staleFence.authVersion + 1),
			last_verified_at: confirmedAt,
			role: USER_ROLES.USER
		});

		await expect(
			fixture.repository.create(
				{ ...fixture.externalUser, role: USER_ROLES.SUPER_ADMIN },
				{
					csrfHash: randomBytes(32),
					expiresAt: new Date(confirmedAt.getTime() + SESSION_TTL_MS),
					lastSeenAt: confirmedAt,
					lastVerifiedAt: observedAt,
					sessionBinding: randomBytes(32).toString('base64url'),
					tokenHash: randomBytes(32)
				},
				staleFence
			)
		).rejects.toBeInstanceOf(SessionCreationRejectedError);
	});

	it('never revives a locally disabled profile during a successful external verification', async () => {
		const fixture = await createFixture(USER_ROLES.USER);
		const before = await pool.query<{ auth_version: string }>(
			'SELECT auth_version::text FROM user_profiles WHERE id = $1',
			[fixture.created.auth.user.id]
		);
		await pool.query('UPDATE user_profiles SET status = 0 WHERE id = $1', [
			fixture.created.auth.user.id
		]);

		const verifiedAt = new Date('2026-07-16T10:05:00Z');
		await expect(
			fixture.repository.applyVerification(
				fixture.created.auth.sessionId,
				fixture.created.auth.user.id,
				fixture.externalUser,
				new Date(verifiedAt.getTime() + SESSION_TTL_MS),
				verifiedAt
			)
		).resolves.toBe(false);

		const after = await pool.query<{ auth_version: string; status: number }>(
			'SELECT auth_version::text, status FROM user_profiles WHERE id = $1',
			[fixture.created.auth.user.id]
		);
		expect(after.rows[0]).toEqual({
			auth_version: before.rows[0]?.auth_version,
			status: 0
		});
	});

	it('keeps a newer concurrent downgrade when an older elevated verification finishes last', async () => {
		const fixture = await createFixture(USER_ROLES.SUPER_ADMIN);
		let releaseOlder!: (user: NewApiUser) => void;
		let markOlderStarted!: () => void;
		const olderStarted = new Promise<void>((resolve) => {
			markOlderStarted = resolve;
		});
		const olderResponse = new Promise<NewApiUser>((resolve) => {
			releaseOlder = resolve;
		});
		const olderVerifier = vi.fn(() => {
			markOlderStarted();
			return olderResponse;
		});
		const newerVerifier = vi
			.fn()
			.mockResolvedValue({ ...fixture.externalUser, role: USER_ROLES.ADMIN });
		const repository = new SessionRepository(pool);
		const olderService = new SessionService(repository, { verifyUser: olderVerifier }, () =>
			new Date('2026-07-16T10:05:00Z')
		);
		const newerService = new SessionService(repository, { verifyUser: newerVerifier }, () =>
			new Date('2026-07-16T10:06:00Z')
		);

		const olderAuthentication = olderService.authenticate(fixture.created.token);
		await olderStarted;
		const newerAuthentication = await newerService.authenticate(fixture.created.token);
		expect(newerAuthentication.kind === 'authenticated' && newerAuthentication.user.role).toBe(
			USER_ROLES.ADMIN
		);

		releaseOlder(fixture.externalUser);
		const completedOlderAuthentication = await olderAuthentication;
		expect(
			completedOlderAuthentication.kind === 'authenticated' && completedOlderAuthentication.user.role
		).toBe(USER_ROLES.ADMIN);

		const profile = await pool.query<{ last_verified_at: Date; role: number }>(
			'SELECT role, last_verified_at FROM user_profiles WHERE id = $1',
			[fixture.created.auth.user.id]
		);
		expect(profile.rows[0]).toEqual({
			last_verified_at: new Date('2026-07-16T10:06:00Z'),
			role: USER_ROLES.ADMIN
		});
		expect(olderVerifier).toHaveBeenCalledWith(fixture.externalUser.id, fixture.sessionBinding);
		expect(newerVerifier).toHaveBeenCalledWith(fixture.externalUser.id, fixture.sessionBinding);
	});

	it('keeps an earlier-request downgrade when a later request read stale elevation first', async () => {
		const fixture = await createFixture(USER_ROLES.SUPER_ADMIN);
		const repository = new SessionRepository(pool);
		let markEarlierStarted!: () => void;
		let releaseEarlierVerification!: (user: NewApiUser) => void;
		let markLaterElevationRead!: () => void;
		let releaseLaterApply!: () => void;
		const earlierStarted = new Promise<void>((resolve) => {
			markEarlierStarted = resolve;
		});
		const earlierVerification = new Promise<NewApiUser>((resolve) => {
			releaseEarlierVerification = resolve;
		});
		const laterElevationRead = new Promise<void>((resolve) => {
			markLaterElevationRead = resolve;
		});
		const laterApply = new Promise<void>((resolve) => {
			releaseLaterApply = resolve;
		});
		const earlierVerifier = vi.fn(() => {
			markEarlierStarted();
			return earlierVerification;
		});
		const laterVerifier = vi.fn().mockResolvedValue(fixture.externalUser);
		const delayedLaterRepository = {
			applyVerification: async (...args: Parameters<SessionRepository['applyVerification']>) => {
				markLaterElevationRead();
				await laterApply;
				return repository.applyVerification(...args);
			},
			findByTokenHash: repository.findByTokenHash.bind(repository)
		};
		const earlierService = new SessionService(repository, { verifyUser: earlierVerifier }, () =>
			new Date('2026-07-16T10:05:00Z')
		);
		const laterService = new SessionService(
			delayedLaterRepository as SessionRepository,
			{ verifyUser: laterVerifier },
			() => new Date('2026-07-16T10:06:00Z')
		);

		const earlierAuthentication = earlierService.authenticate(fixture.created.token);
		await earlierStarted;
		const laterAuthentication = laterService.authenticate(fixture.created.token);
		await laterElevationRead;

		releaseEarlierVerification({ ...fixture.externalUser, role: USER_ROLES.ADMIN });
		const completedEarlierAuthentication = await earlierAuthentication;
		expect(
			completedEarlierAuthentication.kind === 'authenticated' &&
				completedEarlierAuthentication.user.role
		).toBe(USER_ROLES.ADMIN);

		releaseLaterApply();
		const completedLaterAuthentication = await laterAuthentication;
		expect(
			completedLaterAuthentication.kind === 'authenticated' &&
				completedLaterAuthentication.user.role
		).toBe(USER_ROLES.ADMIN);

		const profile = await pool.query<{ last_verified_at: Date; role: number }>(
			'SELECT role, last_verified_at FROM user_profiles WHERE id = $1',
			[fixture.created.auth.user.id]
		);
		expect(profile.rows[0]).toEqual({
			last_verified_at: new Date('2026-07-16T10:06:00Z'),
			role: USER_ROLES.ADMIN
		});
		expect(earlierVerifier).toHaveBeenCalledWith(fixture.externalUser.id, fixture.sessionBinding);
		expect(laterVerifier).toHaveBeenCalledWith(fixture.externalUser.id, fixture.sessionBinding);
	});

	it('fails closed but preserves the session during temporary New API failure', async () => {
		const verifyUser = vi.fn().mockRejectedValue(new NewApiUnavailableError());
		const fixture = await createFixture(USER_ROLES.USER, verifyUser);
		const originalExpiry = fixture.created.auth.sessionExpiresAt;
		fixture.setNow(new Date('2026-07-16T10:05:00Z'));
		await expect(fixture.service.authenticate(fixture.created.token)).resolves.toEqual({
			kind: 'unavailable'
		});

		const stored = await pool.query<{ expires_at: Date; revoked_at: Date | null }>(
			'SELECT expires_at, revoked_at FROM user_sessions WHERE id = $1',
			[fixture.created.auth.sessionId]
		);
		expect(stored.rows[0]).toEqual({ expires_at: originalExpiry, revoked_at: null });
	});

	it('rejects expired sessions and makes logout idempotent', async () => {
		const expired = await createFixture();
		expired.setNow(new Date('2026-07-17T10:00:00Z'));
		await expect(expired.service.authenticate(expired.created.token)).resolves.toEqual({
			clearCookie: true,
			kind: 'anonymous'
		});

		const logout = await createFixture();
		await logout.service.logout(logout.created.token);
		await logout.service.logout(logout.created.token);
		const stored = await pool.query<{ revoked_at: Date | null }>(
			'SELECT revoked_at FROM user_sessions WHERE id = $1',
			[logout.created.auth.sessionId]
		);
		expect(stored.rows[0]?.revoked_at).not.toBeNull();
	});
});
