import { createHash } from 'node:crypto';

import { PairingAgentError, type PairingAgentClient, type PairingBundle } from './pairing-client';
import type { IntegrationRepository, NewAddressDraft } from './repository';
import { createOpaqueToken, hashRestrictedToken, restrictedTokenMatches } from './tokens';
import type {
	BootstrapStatus,
	IntegrationAddressDraft,
	RecoveryState,
	RestrictedSession,
	RestrictedSessionTokens,
	SetupState
} from './types';
import { IntegrationStateError } from './errors';
import { validateInternalBaseUrl, validateNewApiPublicOrigin } from '../security/urls';
import type { IntegrationPromotionCoordinator, PromotionProgress } from './coordinator';

const INITIALIZATION_CREDENTIAL_TTL_MS = 30 * 60 * 1_000;
const RECOVERY_CREDENTIAL_TTL_MS = 15 * 60 * 1_000;
const SETUP_SESSION_TTL_MS = 30 * 60 * 1_000;
const RECOVERY_SESSION_TTL_MS = 15 * 60 * 1_000;

function expiresAt(now: Date, ttlMs: number): Date {
	const value = new Date(now.getTime() + ttlMs);
	if (Number.isNaN(value.getTime())) throw new Error('Credential expiry is invalid');
	return value;
}

function normalizeAddressDraft(input: NewAddressDraft): NewAddressDraft {
	return {
		publicUrl: validateNewApiPublicOrigin(input.publicUrl),
		webUrl: validateInternalBaseUrl(input.webUrl),
		workerUrl: validateInternalBaseUrl(input.workerUrl)
	};
}

function requireHash(value: string): Buffer {
	const hash = hashRestrictedToken(value);
	if (!hash) throw new IntegrationStateError('invalid_credential');
	return hash;
}

function requireExpectedVersion(value: number): number {
	if (!Number.isSafeInteger(value) || value < 0) {
		throw new IntegrationStateError('candidate_version_conflict');
	}
	return value;
}

export interface IssuedRestrictedCredential {
	epoch: number;
	expiresAt: Date;
	token: string;
}

export class IntegrationService {
	constructor(
		private readonly repository: IntegrationRepository,
		private readonly now: () => Date = () => new Date(),
		private readonly tokenFactory: () => string = createOpaqueToken,
		private readonly pairingAgent?: PairingAgentClient,
		private readonly promotionCoordinator?: IntegrationPromotionCoordinator
	) {}

	async bootstrapStatus(): Promise<BootstrapStatus> {
		const state = await this.repository.getControl();
		if (state.lifecycle === 'paired' && state.currentRevision !== null) return 'ready';
		if (state.candidatePhase === 'committing' || state.candidatePhase === 'awaiting_ack') {
			return 'reconciling';
		}
		return 'setup_required';
	}

	async issueInitializationCredential(requestId: string): Promise<IssuedRestrictedCredential> {
		const now = this.now();
		const token = this.tokenFactory();
		const tokenHash = requireHash(token);
		const expiry = expiresAt(now, INITIALIZATION_CREDENTIAL_TTL_MS);
		try {
			const issued = await this.repository.issueInitializationCredential({
				expiresAt: expiry,
				now,
				requestId,
				tokenHash
			});
			return { epoch: issued.epoch, expiresAt: expiry, token };
		} finally {
			tokenHash.fill(0);
		}
	}

	async createSetupSession(credentialToken: string, requestId: string): Promise<RestrictedSessionTokens> {
		const now = this.now();
		const credentialHash = requireHash(credentialToken);
		const sessionToken = this.tokenFactory();
		const csrfToken = this.tokenFactory();
		const sessionHash = requireHash(sessionToken);
		const csrfHash = requireHash(csrfToken);
		const expiry = expiresAt(now, SETUP_SESSION_TTL_MS);
		try {
			await this.repository.exchangeInitializationCredential({
				credentialHash,
				now,
				requestId,
				session: { csrfHash, expiresAt: expiry, sessionHash }
			});
			return { csrfToken, expiresAt: expiry, sessionToken };
		} finally {
			credentialHash.fill(0);
			sessionHash.fill(0);
			csrfHash.fill(0);
		}
	}

	async requireSetupSession(sessionToken: string | undefined): Promise<RestrictedSession> {
		if (!sessionToken) return this.#rejectInvalidSetupSession();
		const sessionHash = requireHash(sessionToken);
		try {
			const session = await this.repository.findSetupSession(sessionHash, this.now());
			if (!session) return this.#rejectInvalidSetupSession();
			return session;
		} finally {
			sessionHash.fill(0);
		}
	}

	async #rejectInvalidSetupSession(): Promise<never> {
		const control = await this.repository.getControl();
		if (
			control.lifecycle !== 'unconfigured' ||
			control.candidatePhase === 'committing' ||
			control.candidatePhase === 'awaiting_ack'
		) {
			throw new IntegrationStateError('setup_closed');
		}
		throw new IntegrationStateError('invalid_session');
	}

	assertSessionCsrf(session: RestrictedSession, csrfToken: string): void {
		if (!restrictedTokenMatches(csrfToken, session.csrfHash)) {
			throw new IntegrationStateError('invalid_session');
		}
	}

	async getSetupState(sessionToken: string | undefined): Promise<SetupState> {
		await this.requireSetupSession(sessionToken);
		await this.promotionCoordinator?.reconcile().catch(() => undefined);
		const state = await this.repository.getSetupState();
		if (!state.setupOpen) throw new IntegrationStateError('setup_closed');
		return state;
	}

	async saveSetupAddresses(input: {
		addressDraft: NewAddressDraft;
		csrfToken: string;
		expectedVersion: number;
		requestId: string;
		sessionToken: string | undefined;
	}): Promise<IntegrationAddressDraft> {
		const session = await this.requireSetupSession(input.sessionToken);
		this.assertSessionCsrf(session, input.csrfToken);
		const saved = await this.repository.saveSetupAddresses({
			draft: normalizeAddressDraft(input.addressDraft),
			expectedVersion: requireExpectedVersion(input.expectedVersion),
			now: this.now(),
			requestId: input.requestId,
			sessionId: session.id
		});
		await this.promotionCoordinator?.start(input.requestId).catch(() => undefined);
		return saved;
	}

	async viewPairingBundle(input: {
		csrfToken: string;
		requestId: string;
		sessionToken: string | undefined;
	}): Promise<PairingBundle> {
		const session = await this.requireSetupSession(input.sessionToken);
		this.assertSessionCsrf(session, input.csrfToken);
		if (!this.pairingAgent) throw new IntegrationStateError('pairing_service_unavailable');
		const epoch = await this.repository.consumeSetupPairingBundle({
			now: this.now(),
			requestId: input.requestId,
			sessionId: session.id
		});
		let bundle: PairingBundle;
		try {
			bundle = await this.pairingAgent.view(epoch);
		} catch (error) {
			if (error instanceof PairingAgentError && error.code === 'already_viewed') {
				throw new IntegrationStateError('pairing_bundle_already_viewed');
			}
			throw new IntegrationStateError('pairing_service_unavailable');
		}
		const webFingerprint = createHash('sha256').update(bundle.webServiceKey).digest();
		const workerFingerprint = createHash('sha256').update(bundle.workerServiceKey).digest();
		try {
			await this.repository.recordServiceKeyFingerprints({ webFingerprint, workerFingerprint });
			return bundle;
		} finally {
			webFingerprint.fill(0);
			workerFingerprint.fill(0);
		}
	}

	async issueRecoveryCredential(requestId: string): Promise<IssuedRestrictedCredential> {
		const now = this.now();
		const token = this.tokenFactory();
		const tokenHash = requireHash(token);
		const expiry = expiresAt(now, RECOVERY_CREDENTIAL_TTL_MS);
		try {
			const issued = await this.repository.issueRecoveryCredential({
				expiresAt: expiry,
				now,
				requestId,
				tokenHash
			});
			return { epoch: issued.epoch, expiresAt: expiry, token };
		} finally {
			tokenHash.fill(0);
		}
	}

	async createRecoverySession(
		credentialToken: string,
		requestId: string
	): Promise<RestrictedSessionTokens> {
		const now = this.now();
		const credentialHash = requireHash(credentialToken);
		const sessionToken = this.tokenFactory();
		const csrfToken = this.tokenFactory();
		const sessionHash = requireHash(sessionToken);
		const csrfHash = requireHash(csrfToken);
		const expiry = expiresAt(now, RECOVERY_SESSION_TTL_MS);
		try {
			await this.repository.exchangeRecoveryCredential({
				credentialHash,
				now,
				requestId,
				session: { csrfHash, expiresAt: expiry, sessionHash }
			});
			return { csrfToken, expiresAt: expiry, sessionToken };
		} finally {
			credentialHash.fill(0);
			sessionHash.fill(0);
			csrfHash.fill(0);
		}
	}

	async requireRecoverySession(sessionToken: string | undefined): Promise<RestrictedSession> {
		if (!sessionToken) throw new IntegrationStateError('invalid_session');
		const sessionHash = requireHash(sessionToken);
		try {
			const session = await this.repository.findRecoverySession(sessionHash, this.now());
			if (!session) throw new IntegrationStateError('invalid_session');
			return session;
		} finally {
			sessionHash.fill(0);
		}
	}

	async getRecoveryState(sessionToken: string | undefined): Promise<RecoveryState> {
		await this.requireRecoverySession(sessionToken);
		await this.promotionCoordinator?.reconcile().catch(() => undefined);
		return this.repository.getRecoveryState();
	}

	async saveRecoveryAddresses(input: {
		addressDraft: NewAddressDraft;
		csrfToken: string;
		expectedVersion: number;
		requestId: string;
		sessionToken: string | undefined;
	}): Promise<IntegrationAddressDraft> {
		const session = await this.requireRecoverySession(input.sessionToken);
		this.assertSessionCsrf(session, input.csrfToken);
		const saved = await this.repository.saveRecoveryAddresses({
			draft: normalizeAddressDraft(input.addressDraft),
			expectedVersion: requireExpectedVersion(input.expectedVersion),
			now: this.now(),
			requestId: input.requestId,
			sessionId: session.id
		});
		await this.promotionCoordinator?.start(input.requestId).catch(() => undefined);
		return saved;
	}

	async receiveCandidateOffer(
		input: unknown,
		authenticatedCandidateVersion: number,
		requestId: string
	): Promise<'accepted' | 'duplicate'> {
		if (!this.promotionCoordinator) throw new IntegrationStateError('pairing_service_unavailable');
		return this.promotionCoordinator.receiveOffer(input, authenticatedCandidateVersion, requestId);
	}

	async startSetupPromotion(input: {
		csrfToken: string;
		requestId: string;
		sessionToken: string | undefined;
	}): Promise<PromotionProgress> {
		const session = await this.requireSetupSession(input.sessionToken);
		this.assertSessionCsrf(session, input.csrfToken);
		if (!this.promotionCoordinator) throw new IntegrationStateError('pairing_service_unavailable');
		return this.promotionCoordinator.start(input.requestId);
	}

	async startRecoveryPromotion(input: {
		csrfToken: string;
		requestId: string;
		sessionToken: string | undefined;
	}): Promise<PromotionProgress> {
		const session = await this.requireRecoverySession(input.sessionToken);
		this.assertSessionCsrf(session, input.csrfToken);
		if (!this.promotionCoordinator) throw new IntegrationStateError('pairing_service_unavailable');
		return this.promotionCoordinator.start(input.requestId);
	}

	async getSetupPromotion(input: {
		promotionId: string;
		sessionToken: string | undefined;
	}): Promise<PromotionProgress> {
		await this.requireSetupSession(input.sessionToken);
		if (!this.promotionCoordinator) throw new IntegrationStateError('pairing_service_unavailable');
		await this.promotionCoordinator.reconcile().catch(() => undefined);
		return this.promotionCoordinator.progress(input.promotionId);
	}

	async getRecoveryPromotion(input: {
		promotionId: string;
		sessionToken: string | undefined;
	}): Promise<PromotionProgress> {
		await this.requireRecoverySession(input.sessionToken);
		if (!this.promotionCoordinator) throw new IntegrationStateError('pairing_service_unavailable');
		await this.promotionCoordinator.reconcile().catch(() => undefined);
		return this.promotionCoordinator.progress(input.promotionId);
	}
}
