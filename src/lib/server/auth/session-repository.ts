import { createHash } from 'node:crypto';

import type { Pool, PoolClient } from 'pg';

import type { NewApiUser } from '../new-api/web-client';
import { withTransaction } from '../db/transaction';
import { isUserRole } from './roles';
import type { AuthStorageSummary, AuthUser } from './types';

interface SessionDbRow {
	csrf_hash: Buffer;
	default_quota_bytes: string | null;
	expires_at: Date;
	last_verified_at: Date;
	new_api_user_id: string;
	quota_bytes: string | null;
	quota_mode: 'fixed' | 'inherit' | 'unlimited' | null;
	reserved_bytes: string;
	result_bytes: string;
	role: number;
	session_binding: string;
	session_id: string;
	status: number;
	temporary_bytes: string;
	user_id: string;
	username: string;
}

interface ProfileAuthRow {
	auth_version: string;
	id: string;
	new_api_user_id: string;
	status: number;
}

export interface SessionCreationFence {
	authVersion: number;
	userId: string;
}

export class SessionCreationRejectedError extends Error {
	constructor() {
		super('Session creation was rejected by a revocation barrier');
		this.name = 'SessionCreationRejectedError';
	}
}

export interface SessionRecord {
	csrfHash: Buffer;
	expiresAt: Date;
	lastVerifiedAt: Date;
	sessionBinding: string;
	sessionId: string;
	storage: AuthStorageSummary;
	user: AuthUser;
}

export interface NewSessionRecord {
	csrfHash: Buffer;
	expiresAt: Date;
	lastSeenAt: Date;
	lastVerifiedAt: Date;
	sessionBinding: string;
	tokenHash: Buffer;
}

function safeNumber(value: string, field: string): number {
	const parsed = Number(value);
	if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`Invalid ${field} in session data`);
	return parsed;
}

function hashSessionBinding(binding: string): Buffer {
	return createHash('sha256').update(binding).digest();
}

function mapSession(row: SessionDbRow): SessionRecord {
	if (!isUserRole(row.role) || row.status !== 1) throw new Error('Invalid user identity in session data');
	const newApiUserId = safeNumber(row.new_api_user_id, 'New API user ID');
	const resultBytes = safeNumber(row.result_bytes, 'result bytes');
	const temporaryBytes = safeNumber(row.temporary_bytes, 'temporary bytes');
	const reservedBytes = safeNumber(row.reserved_bytes, 'reserved bytes');
	const unlimited = row.quota_mode === 'unlimited';
	const effectiveQuota = row.quota_mode === 'fixed' ? row.quota_bytes : row.default_quota_bytes;
	if (!unlimited && effectiveQuota === null) throw new Error('Quota setting is unavailable');
	const quotaBytes = unlimited ? null : safeNumber(effectiveQuota as string, 'quota bytes');

	return {
		csrfHash: row.csrf_hash,
		expiresAt: row.expires_at,
		lastVerifiedAt: row.last_verified_at,
		sessionBinding: row.session_binding,
		sessionId: row.session_id,
		storage: { quotaBytes, reservedBytes, resultBytes, temporaryBytes, unlimited },
		user: {
			id: row.user_id,
			newApiUserId,
			role: row.role,
			username: row.username
		}
	};
}

async function selectSession(
	client: Pool | PoolClient,
	tokenHash: Buffer,
	now: Date
): Promise<SessionRecord | undefined> {
	const result = await client.query<SessionDbRow>(
		`SELECT s.id AS session_id, s.csrf_hash, s.expires_at, s.last_verified_at,
		        s.session_binding,
		        p.id AS user_id, p.new_api_user_id, p.username, p.role, p.status,
		        COALESCE(a.result_bytes, 0)::text AS result_bytes,
		        COALESCE(a.temporary_bytes, 0)::text AS temporary_bytes,
		        COALESCE(a.reserved_bytes, 0)::text AS reserved_bytes,
		        q.mode AS quota_mode, q.quota_bytes::text,
		        settings.value #>> '{}' AS default_quota_bytes
		 FROM user_sessions s
		 JOIN user_profiles p ON p.id = s.user_id
		 LEFT JOIN storage_accounts a ON a.user_id = p.id
		 LEFT JOIN user_storage_quotas q ON q.user_id = p.id
		 LEFT JOIN app_settings settings ON settings.key = 'default_quota_bytes'
			 WHERE s.token_hash = $1
			   AND s.revoked_at IS NULL
			   AND s.expires_at > $2
			   AND p.status = 1`,
		[tokenHash, now]
	);
	return result.rows[0] ? mapSession(result.rows[0]) : undefined;
}

async function lockUserAuthentication(client: PoolClient, newApiUserId: number | string): Promise<void> {
	await client.query(
		"SELECT pg_advisory_xact_lock(hashtextextended('image-auth-user:' || $1::text, 0))",
		[String(newApiUserId)]
	);
}

async function loadProfileForRevocation(
	client: PoolClient,
	userId: string
): Promise<ProfileAuthRow | undefined> {
	const result = await client.query<ProfileAuthRow>(
		`SELECT id, new_api_user_id::text, status, auth_version::text
		 FROM user_profiles
		 WHERE id = $1`,
		[userId]
	);
	return result.rows[0];
}

export class SessionRepository {
	constructor(private readonly pool: Pool) {}

	findByTokenHash(tokenHash: Buffer, now: Date): Promise<SessionRecord | undefined> {
		return selectSession(this.pool, tokenHash, now);
	}

	prepareSessionCreation(user: NewApiUser, observedAt: Date): Promise<SessionCreationFence> {
		return withTransaction(this.pool, async (client) => {
			await lockUserAuthentication(client, user.id);
			await client.query(
				`INSERT INTO user_profiles
				 (new_api_user_id, username, role, status, last_verified_at)
				 VALUES ($1, $2, $3, $4, $5)
				 ON CONFLICT (new_api_user_id) DO NOTHING`,
				[user.id, user.username, user.role, user.status, observedAt]
			);
			const profileResult = await client.query<ProfileAuthRow>(
				`SELECT id, new_api_user_id::text, status, auth_version::text
				 FROM user_profiles
				 WHERE new_api_user_id = $1`,
				[user.id]
			);
			const profile = profileResult.rows[0];
			if (!profile) throw new Error('Unable to prepare SSO user');
			return {
				authVersion: safeNumber(profile.auth_version, 'auth version'),
				userId: profile.id
			};
		});
	}

	async create(
		user: NewApiUser,
		session: NewSessionRecord,
		fence: SessionCreationFence
	): Promise<SessionRecord> {
		await withTransaction(this.pool, async (client) => {
			await lockUserAuthentication(client, user.id);
			const profileResult = await client.query<ProfileAuthRow>(
				`SELECT id, new_api_user_id::text, status, auth_version::text
				 FROM user_profiles
				 WHERE id = $1 AND new_api_user_id = $2`,
				[fence.userId, user.id]
			);
			const profile = profileResult.rows[0];
			if (!profile || safeNumber(profile.auth_version, 'auth version') !== fence.authVersion) {
				throw new SessionCreationRejectedError();
			}
			const userId = profile.id;
			const bindingHash = hashSessionBinding(session.sessionBinding);
			const rejectedBinding = await client.query(
				`SELECT 1
				 FROM session_binding_revocations
				 WHERE user_id = $1 AND binding_hash = $2`,
				[userId, bindingHash]
			);
			if (rejectedBinding.rowCount !== 0) throw new SessionCreationRejectedError();
			const updatedProfile = await client.query(
				`UPDATE user_profiles
				 SET username = $3,
				     role = $4,
				     status = $5,
				     last_verified_at = GREATEST(last_verified_at, $6),
				     auth_version = auth_version + 1
				 WHERE id = $1 AND new_api_user_id = $2 AND auth_version = $7`,
				[userId, user.id, user.username, user.role, user.status, session.lastVerifiedAt, fence.authVersion]
			);
			if (updatedProfile.rowCount !== 1) throw new SessionCreationRejectedError();
			await client.query('INSERT INTO storage_accounts (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [
				userId
			]);
			await client.query(
				`INSERT INTO user_sessions
				 (token_hash, user_id, csrf_hash, expires_at, last_seen_at, last_verified_at,
				  session_binding, created_at)
				 VALUES ($1, $2, $3, $4, $5, $6, $7, $5)`,
				[
					session.tokenHash,
					userId,
					session.csrfHash,
					session.expiresAt,
					session.lastSeenAt,
					session.lastVerifiedAt,
					session.sessionBinding
				]
			);
		});

		const created = await selectSession(this.pool, session.tokenHash, session.lastSeenAt);
		if (!created) throw new Error('Unable to load persisted session');
		return created;
	}

	async touch(sessionId: string, expiresAt: Date, now: Date): Promise<boolean> {
		const result = await this.pool.query(
			`UPDATE user_sessions
			 SET expires_at = GREATEST(expires_at, $2),
			     last_seen_at = GREATEST(last_seen_at, $3)
			 WHERE id = $1 AND revoked_at IS NULL AND expires_at > $3`,
			[sessionId, expiresAt, now]
		);
		return result.rowCount === 1;
	}

	async applyVerification(
		sessionId: string,
		userId: string,
		user: NewApiUser,
		expiresAt: Date,
		now: Date
	): Promise<boolean> {
		return withTransaction(this.pool, async (client) => {
			await lockUserAuthentication(client, user.id);
			const lockedSession = await client.query(
				`SELECT 1
				 FROM user_sessions
				 WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL AND expires_at > $3
				 FOR UPDATE`,
				[sessionId, userId, now]
			);
			if (lockedSession.rowCount !== 1) return false;

			const profile = await client.query(
				`UPDATE user_profiles
				 SET username = $3,
				     role = CASE WHEN role >= $4 THEN $4 ELSE role END,
				     status = $5,
				     last_verified_at = GREATEST(last_verified_at, $6),
				     auth_version = auth_version + 1
				 WHERE id = $1 AND new_api_user_id = $2
				   AND status = 1`,
				[userId, user.id, user.username, user.role, user.status, now]
			);
			if (profile.rowCount !== 1) return false;

			const session = await client.query(
				`UPDATE user_sessions
				 SET expires_at = GREATEST(expires_at, $2),
				     last_seen_at = GREATEST(last_seen_at, $3),
				     last_verified_at = GREATEST(last_verified_at, $3)
				 WHERE id = $1 AND user_id = $4 AND revoked_at IS NULL AND expires_at > $3`,
				[sessionId, expiresAt, now, userId]
			);
			return session.rowCount === 1;
		});
	}

	async revokeByTokenHash(tokenHash: Buffer, now: Date): Promise<void> {
		await this.pool.query(
			'UPDATE user_sessions SET revoked_at = COALESCE(revoked_at, $2) WHERE token_hash = $1',
			[tokenHash, now]
		);
	}

	async revokeBindingSessions(userId: string, sessionBinding: string, now: Date): Promise<void> {
		const bindingHash = hashSessionBinding(sessionBinding);
		await withTransaction(this.pool, async (client) => {
			const profile = await loadProfileForRevocation(client, userId);
			if (!profile) return;
			await lockUserAuthentication(client, profile.new_api_user_id);
			await client.query('UPDATE user_profiles SET auth_version = auth_version + 1 WHERE id = $1', [
				userId
			]);
			await client.query(
				`INSERT INTO session_binding_revocations (user_id, binding_hash, revoked_at)
				 VALUES ($1, $2, $3)
				 ON CONFLICT (user_id, binding_hash) DO UPDATE
				 SET revoked_at = GREATEST(session_binding_revocations.revoked_at, EXCLUDED.revoked_at)`,
				[userId, bindingHash, now]
			);
			await client.query(
				`UPDATE user_sessions
				 SET revoked_at = COALESCE(revoked_at, $3)
				 WHERE user_id = $1 AND session_binding = $2`,
				[userId, sessionBinding, now]
			);
		});
	}

	async revokeUserSessions(userId: string, now: Date): Promise<void> {
		await withTransaction(this.pool, async (client) => {
			const profile = await loadProfileForRevocation(client, userId);
			if (!profile) return;
			await lockUserAuthentication(client, profile.new_api_user_id);
			await client.query(
				`UPDATE user_profiles
				 SET status = 0,
				     last_verified_at = GREATEST(last_verified_at, $2),
				     auth_version = auth_version + 1
				 WHERE id = $1`,
				[userId, now]
			);
			await client.query(
				'UPDATE user_sessions SET revoked_at = COALESCE(revoked_at, $2) WHERE user_id = $1',
				[userId, now]
			);
		});
	}

	async getSetting(key: 'new_api_internal_url' | 'new_api_public_url'): Promise<string | undefined> {
		const result = await this.pool.query<{ value: unknown }>(
			'SELECT value FROM app_settings WHERE key = $1',
			[key]
		);
		return typeof result.rows[0]?.value === 'string' ? result.rows[0].value : undefined;
	}
}
