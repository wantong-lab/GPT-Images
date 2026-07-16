import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';

import { deriveCsrfToken } from '../../../src/lib/server/auth/csrf';
import { requireSuperAdmin, USER_ROLES } from '../../../src/lib/server/auth/roles';
import { SessionRepository } from '../../../src/lib/server/auth/session-repository';
import {
	SESSION_TTL_MS,
	SessionService
} from '../../../src/lib/server/auth/session-service';
import {
	NewApiIdentityRejectedError,
	NewApiUnavailableError,
	type NewApiUser
} from '../../../src/lib/server/new-api/web-client';
import {
	closeDbPool,
	createDbPool,
	runMigrations
} from '../../../src/lib/server/db/index';

const testDatabaseUrl = process.env.TEST_DATABASE_URL;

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

	async function createFixture(
		role: NewApiUser['role'] = USER_ROLES.USER,
		verifyUser = vi.fn()
	) {
		let now = new Date('2026-07-16T10:00:00Z');
		const repository = new SessionRepository(pool);
		const service = new SessionService(repository, { verifyUser }, () => now);
		const externalUser = newApiUser(role);
		const created = await service.create(externalUser);
		createdUsers.add(created.auth.user.id);
		return {
			created,
			externalUser,
			repository,
			service,
			setNow(value: Date) {
				now = value;
			}
		};
	}

	it('stores only SHA-256 token and CSRF digests', async () => {
		const fixture = await createFixture();
		const result = await pool.query<{
			csrf_hash: string;
			row_text: string;
			token_hash: string;
		}>(
			`SELECT encode(token_hash, 'hex') AS token_hash,
			        encode(csrf_hash, 'hex') AS csrf_hash,
			        to_jsonb(user_sessions)::text AS row_text
			 FROM user_sessions WHERE id = $1`,
			[fixture.created.auth.sessionId]
		);
		const row = result.rows[0];
		expect(row?.token_hash).toMatch(/^[0-9a-f]{64}$/);
		expect(row?.csrf_hash).toMatch(/^[0-9a-f]{64}$/);
		expect(row?.row_text).not.toContain(fixture.created.token);
		expect(row?.row_text).not.toContain(fixture.created.auth.csrfToken);
		expect(fixture.created.auth.csrfToken).toBe(deriveCsrfToken(fixture.created.token));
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
		expect(() => requireSuperAdmin(auth)).toThrow();
		const profile = await pool.query<{ role: number }>('SELECT role FROM user_profiles WHERE id = $1', [
			fixture.created.auth.user.id
		]);
		expect(profile.rows[0]?.role).toBe(USER_ROLES.ADMIN);
	});

	it('revokes sessions when New API rejects a disabled or deleted user', async () => {
		const verifyUser = vi.fn().mockRejectedValue(new NewApiIdentityRejectedError());
		const fixture = await createFixture(USER_ROLES.USER, verifyUser);
		fixture.setNow(new Date('2026-07-16T10:05:00Z'));
		await expect(fixture.service.authenticate(fixture.created.token)).resolves.toEqual({
			clearCookie: true,
			kind: 'anonymous'
		});

		const stored = await pool.query<{ revoked_at: Date | null }>(
			'SELECT revoked_at FROM user_sessions WHERE id = $1',
			[fixture.created.auth.sessionId]
		);
		expect(stored.rows[0]?.revoked_at).toEqual(new Date('2026-07-16T10:05:00Z'));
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
