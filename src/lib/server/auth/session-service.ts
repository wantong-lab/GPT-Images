import { randomBytes, timingSafeEqual } from 'node:crypto';

import type { NewApiSsoIdentity, NewApiUser } from '../new-api/web-client';
import {
	isValidNewApiSessionBinding,
	NewApiIdentityRejectedError,
	NewApiSessionBindingRejectedError,
	NewApiUnavailableError
} from '../new-api/web-client';
import { deriveCsrfToken, hashOpaqueToken, isValidSessionToken } from './csrf';
import {
	SessionCreationRejectedError,
	type SessionRecord,
	type SessionRepository
} from './session-repository';
import type { CreatedSession, RequestAuth } from './types';

export const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
export const USER_REVERIFY_INTERVAL_MS = 5 * 60 * 1000;
export const SSO_ISSUED_AT_MAX_AGE_MS = 2 * 60 * 1000;
export const SSO_ISSUED_AT_MAX_FUTURE_SKEW_MS = 30 * 1000;
const SESSION_CREATE_MAX_ATTEMPTS = 2;

export interface NewApiUserVerifier {
	verifyUser(userId: number, sessionBinding: string): Promise<NewApiUser>;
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
					verified = await this.verifier.verifyUser(
						record.user.newApiUserId,
						record.sessionBinding
					);
				} catch (error) {
					if (error instanceof NewApiSessionBindingRejectedError) {
						await this.repository.revokeBindingSessions(
							record.user.id,
							record.sessionBinding,
							now
						);
						return { clearCookie: true, kind: 'anonymous' };
					}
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
				record = await this.repository.findByTokenHash(tokenHash, now);
				if (!record) return { clearCookie: true, kind: 'anonymous' };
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

	async create(identity: NewApiSsoIdentity): Promise<CreatedSession> {
		const receivedAt = this.now();
		const issuedAt = identity.issuedAt.getTime();
		if (
			identity.user.status !== 1 ||
			!Number.isFinite(issuedAt) ||
			issuedAt < receivedAt.getTime() - SSO_ISSUED_AT_MAX_AGE_MS ||
			issuedAt > receivedAt.getTime() + SSO_ISSUED_AT_MAX_FUTURE_SKEW_MS ||
			!isValidNewApiSessionBinding(identity.sessionBinding)
		) {
			throw new NewApiUnavailableError();
		}

		for (let attempt = 0; attempt < SESSION_CREATE_MAX_ATTEMPTS; attempt += 1) {
			const fence = await this.repository.prepareSessionCreation(identity.user, receivedAt);
			let verified: NewApiUser;
			try {
				verified = await this.verifier.verifyUser(identity.user.id, identity.sessionBinding);
			} catch (error) {
				const rejectedAt = this.now();
				if (error instanceof NewApiSessionBindingRejectedError) {
					await this.repository.revokeBindingSessions(
						fence.userId,
						identity.sessionBinding,
						rejectedAt
					);
				}
				if (error instanceof NewApiIdentityRejectedError) {
					await this.repository.revokeUserSessions(fence.userId, rejectedAt);
				}
				throw error;
			}
			if (verified.id !== identity.user.id || verified.status !== 1) throw new NewApiUnavailableError();

			const verifiedAt = this.now();
			const token = randomBytes(32).toString('base64url');
			const csrfToken = deriveCsrfToken(token);
			const tokenHash = hashOpaqueToken(token);
			const csrfHash = hashOpaqueToken(csrfToken);
			try {
				let record: SessionRecord;
				try {
					record = await this.repository.create(
						verified,
						{
							csrfHash,
							expiresAt: new Date(verifiedAt.getTime() + SESSION_TTL_MS),
							lastSeenAt: verifiedAt,
							lastVerifiedAt: verifiedAt,
							sessionBinding: identity.sessionBinding,
							tokenHash
						},
						fence
					);
				} catch (error) {
					if (error instanceof SessionCreationRejectedError) {
						if (attempt + 1 < SESSION_CREATE_MAX_ATTEMPTS) continue;
						throw new NewApiUnavailableError();
					}
					throw error;
				}
				const auth = this.#authenticated(record, token);
				if (auth.kind !== 'authenticated') {
					throw new Error('Persisted CSRF hash does not match session');
				}
				return { auth, token };
			} finally {
				tokenHash.fill(0);
				csrfHash.fill(0);
			}
		}
		throw new NewApiUnavailableError();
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
