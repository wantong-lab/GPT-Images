import { randomBytes, timingSafeEqual } from 'node:crypto';

import type { NewApiUser } from '../new-api/web-client';
import { NewApiIdentityRejectedError, NewApiUnavailableError } from '../new-api/web-client';
import { deriveCsrfToken, hashOpaqueToken, isValidSessionToken } from './csrf';
import type { SessionRecord, SessionRepository } from './session-repository';
import type { CreatedSession, RequestAuth } from './types';

export const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
export const USER_REVERIFY_INTERVAL_MS = 5 * 60 * 1000;

export interface NewApiUserVerifier {
	verifyUser(userId: number): Promise<NewApiUser>;
}

export class SessionService {
	constructor(
		private readonly repository: SessionRepository,
		private readonly verifier: NewApiUserVerifier,
		private readonly now: () => Date = () => new Date()
	) {}

	#authenticated(record: SessionRecord, sessionToken: string): RequestAuth {
		const csrfToken = deriveCsrfToken(sessionToken);
		const expectedHash = hashOpaqueToken(csrfToken);
		try {
			if (!timingSafeEqual(expectedHash, record.csrfHash)) {
				return { clearCookie: true, kind: 'anonymous' };
			}
		} finally {
			expectedHash.fill(0);
		}

		return {
			csrfToken,
			kind: 'authenticated',
			refreshCookie: true,
			sessionExpiresAt: record.expiresAt,
			sessionId: record.sessionId,
			storage: record.storage,
			user: record.user
		};
	}

	async authenticate(sessionToken: string | undefined): Promise<RequestAuth> {
		if (!sessionToken) return { clearCookie: false, kind: 'anonymous' };
		if (!isValidSessionToken(sessionToken)) return { clearCookie: true, kind: 'anonymous' };

		const now = this.now();
		const tokenHash = hashOpaqueToken(sessionToken);
		try {
			let record = await this.repository.findByTokenHash(tokenHash, now);
			if (!record) return { clearCookie: true, kind: 'anonymous' };

			const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);
			if (now.getTime() - record.lastVerifiedAt.getTime() >= USER_REVERIFY_INTERVAL_MS) {
				let verified: NewApiUser;
				try {
					verified = await this.verifier.verifyUser(record.user.newApiUserId);
				} catch (error) {
					if (error instanceof NewApiIdentityRejectedError) {
						await this.repository.revokeUserSessions(record.user.id, now);
						return { clearCookie: true, kind: 'anonymous' };
					}
					if (error instanceof NewApiUnavailableError) return { kind: 'unavailable' };
					throw error;
				}

				const applied = await this.repository.applyVerification(
					record.sessionId,
					record.user.id,
					verified,
					expiresAt,
					now
				);
				if (!applied) return { clearCookie: true, kind: 'anonymous' };
				record = await this.repository.findByTokenHash(tokenHash, now);
				if (!record) return { clearCookie: true, kind: 'anonymous' };
			} else {
				const touched = await this.repository.touch(record.sessionId, expiresAt, now);
				if (!touched) return { clearCookie: true, kind: 'anonymous' };
				record = { ...record, expiresAt };
			}

			const authenticated = this.#authenticated(record, sessionToken);
			if (authenticated.kind !== 'authenticated') {
				await this.repository.revokeByTokenHash(tokenHash, now);
			}
			return authenticated;
		} finally {
			tokenHash.fill(0);
		}
	}

	async create(user: NewApiUser): Promise<CreatedSession> {
		if (user.status !== 1) throw new NewApiIdentityRejectedError();
		const now = this.now();
		const token = randomBytes(32).toString('base64url');
		const csrfToken = deriveCsrfToken(token);
		const tokenHash = hashOpaqueToken(token);
		const csrfHash = hashOpaqueToken(csrfToken);
		try {
			const record = await this.repository.create(user, {
				csrfHash,
				expiresAt: new Date(now.getTime() + SESSION_TTL_MS),
				lastSeenAt: now,
				lastVerifiedAt: now,
				tokenHash
			});
			const auth = this.#authenticated(record, token);
			if (auth.kind !== 'authenticated') throw new Error('Persisted CSRF hash does not match session');
			return { auth, token };
		} finally {
			tokenHash.fill(0);
			csrfHash.fill(0);
		}
	}

	async logout(sessionToken: string | undefined): Promise<void> {
		if (!sessionToken || !isValidSessionToken(sessionToken)) return;
		const tokenHash = hashOpaqueToken(sessionToken);
		try {
			await this.repository.revokeByTokenHash(tokenHash, this.now());
		} finally {
			tokenHash.fill(0);
		}
	}
}
