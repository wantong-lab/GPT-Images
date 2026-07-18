import type { Pool, PoolClient } from 'pg';

import { withTransaction } from '../db/transaction';
import { IntegrationStateError } from './errors';
import type {
	IntegrationAddressDraft,
	IntegrationControlState,
	CurrentIntegrationConfiguration,
	RecoveryState,
	RestrictedSession,
	SetupState
} from './types';

interface ControlRow {
	availability: IntegrationControlState['availability'];
	break_glass_phase: IntegrationControlState['breakGlassPhase'];
	candidate_phase: IntegrationControlState['candidatePhase'];
	current_candidate_version: string;
	current_revision: string | null;
	generation_service_paused: boolean;
	initialization_epoch: string;
	installation_id: string;
	lifecycle: IntegrationControlState['lifecycle'];
}

interface CandidateRow {
	public_url: string;
	version: string;
	web_url: string;
	worker_url: string;
}

interface CredentialRow {
	epoch: string;
	id: string;
}

interface BundleViewRow extends CredentialRow {
	pairing_bundle_viewed_at: Date | null;
}

interface SessionRow {
	csrf_hash: Buffer;
	expires_at: Date;
	id: string;
}

interface CurrentConfigurationRow {
	availability: CurrentIntegrationConfiguration['availability'];
	availability_epoch: string;
	generation_service_paused: boolean;
	public_url: string;
	revision: string;
	svelte_public_url: string;
	web_url: string;
	worker_url: string;
}

export interface NewAddressDraft {
	publicUrl: string;
	webUrl: string;
	workerUrl: string;
}

export interface RestrictedCredentialIssue {
	epoch: number;
	id: string;
}

export interface RestrictedSessionInsert {
	csrfHash: Buffer;
	expiresAt: Date;
	sessionHash: Buffer;
}

function safeInteger(value: string, field: string): number {
	const parsed = Number(value);
	if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`Invalid ${field}`);
	return parsed;
}

function mapControl(row: ControlRow): IntegrationControlState {
	return {
		availability: row.availability,
		breakGlassPhase: row.break_glass_phase,
		candidatePhase: row.candidate_phase,
		currentCandidateVersion: safeInteger(row.current_candidate_version, 'candidate version'),
		currentRevision:
			row.current_revision === null ? null : safeInteger(row.current_revision, 'current revision'),
		generationServicePaused: row.generation_service_paused,
		initializationEpoch: safeInteger(row.initialization_epoch, 'initialization epoch'),
		installationId: row.installation_id,
		lifecycle: row.lifecycle
	};
}

function mapCandidate(row: CandidateRow | undefined): IntegrationAddressDraft | null {
	return row
		? {
				publicUrl: row.public_url,
				version: safeInteger(row.version, 'candidate version'),
				webUrl: row.web_url,
				workerUrl: row.worker_url
			}
		: null;
}

async function lockControl(client: PoolClient): Promise<ControlRow> {
	const result = await client.query<ControlRow>(
		`SELECT lifecycle, current_revision::text, candidate_phase, availability,
		        generation_service_paused, current_candidate_version::text,
		        initialization_epoch::text, break_glass_phase, installation_id::text
		 FROM integration_control
		 WHERE singleton = true
		 FOR UPDATE`
	);
	const row = result.rows[0];
	if (!row) throw new Error('Integration control row is unavailable');
	return row;
}

async function readCandidate(
	client: Pool | PoolClient,
	version: number
): Promise<IntegrationAddressDraft | null> {
	if (version === 0) return null;
	const result = await client.query<CandidateRow>(
		`SELECT version::text, public_url, web_url, worker_url
		 FROM integration_address_candidates
		 WHERE version = $1`,
		[version]
	);
	return mapCandidate(result.rows[0]);
}

async function audit(
	client: PoolClient,
	action: string,
	targetId: string,
	requestId: string,
	after: Record<string, unknown>
): Promise<void> {
	await client.query(
		`INSERT INTO audit_logs
		 (action, target_type, target_id, after, request_id)
		 VALUES ($1, 'integration', $2, $3::jsonb, $4)`,
		[action, targetId, JSON.stringify(after), requestId]
	);
}

async function findRestrictedSession(
	client: Pool | PoolClient,
	table: 'recovery_sessions' | 'setup_sessions',
	sessionHash: Buffer,
	now: Date
): Promise<RestrictedSession | undefined> {
	const result = await client.query<SessionRow>(
		`SELECT id, csrf_hash, expires_at
		 FROM ${table}
		 WHERE token_hash = $1
		   AND revoked_at IS NULL
		   AND expires_at > $2`,
		[sessionHash, now]
	);
	const row = result.rows[0];
	return row ? { csrfHash: row.csrf_hash, expiresAt: row.expires_at, id: row.id } : undefined;
}

async function writeAddressDraft(
	client: PoolClient,
	control: ControlRow,
	draft: NewAddressDraft,
	expectedVersion: number
): Promise<IntegrationAddressDraft> {
	if (['probing', 'prepared', 'committing', 'awaiting_ack'].includes(control.candidate_phase)) {
		throw new IntegrationStateError('candidate_version_conflict');
	}
	const unresolved = await client.query(
		`SELECT 1
		 FROM integration_revisions
		 WHERE phase IN ('probing', 'prepared', 'commit_decided', 'committed')
		 LIMIT 1`
	);
	if (unresolved.rowCount !== 0) throw new IntegrationStateError('candidate_version_conflict');
	const currentVersion = safeInteger(control.current_candidate_version, 'candidate version');
	if (currentVersion !== expectedVersion) {
		throw new IntegrationStateError('candidate_version_conflict');
	}
	const nextVersion = currentVersion + 1;
	if (!Number.isSafeInteger(nextVersion)) throw new Error('Candidate version exhausted');
	const inserted = await client.query<CandidateRow>(
		`INSERT INTO integration_address_candidates
		 (version, public_url, web_url, worker_url)
		 VALUES ($1, $2, $3, $4)
		 RETURNING version::text, public_url, web_url, worker_url`,
		[nextVersion, draft.publicUrl, draft.webUrl, draft.workerUrl]
	);
	await client.query(
		`UPDATE integration_control
		 SET current_candidate_version = $1,
		     candidate_phase = 'draft'
		 WHERE singleton = true`,
		[nextVersion]
	);
	const mapped = mapCandidate(inserted.rows[0]);
	if (!mapped) throw new Error('Unable to persist integration address candidate');
	return mapped;
}

export class IntegrationRepository {
	constructor(private readonly pool: Pool) {}

	async getControl(): Promise<IntegrationControlState> {
		const result = await this.pool.query<ControlRow>(
			`SELECT lifecycle, current_revision::text, candidate_phase, availability,
			        generation_service_paused, current_candidate_version::text,
			        initialization_epoch::text, break_glass_phase, installation_id::text
			 FROM integration_control
			 WHERE singleton = true`
		);
		const row = result.rows[0];
		if (!row) throw new Error('Integration control row is unavailable');
		return mapControl(row);
	}

	async getCurrentConfiguration(): Promise<CurrentIntegrationConfiguration | undefined> {
		const result = await this.pool.query<CurrentConfigurationRow>(
			`SELECT revision::text, availability, availability_epoch::text,
			        generation_service_paused, public_url, web_url, worker_url, svelte_public_url
			 FROM current_integration_configuration`
		);
		const row = result.rows[0];
		return row
			? {
					availability: row.availability,
					availabilityEpoch: safeInteger(row.availability_epoch, 'availability epoch'),
					generationServicePaused: row.generation_service_paused,
					publicUrl: row.public_url,
					revision: safeInteger(row.revision, 'integration revision'),
					sveltePublicUrl: row.svelte_public_url,
					webUrl: row.web_url,
					workerUrl: row.worker_url
				}
			: undefined;
	}

	issueInitializationCredential(input: {
		expiresAt: Date;
		now: Date;
		requestId: string;
		tokenHash: Buffer;
	}): Promise<RestrictedCredentialIssue> {
		return withTransaction(this.pool, async (client) => {
			const control = await lockControl(client);
			if (
				control.lifecycle !== 'unconfigured' ||
				control.candidate_phase === 'committing' ||
				control.candidate_phase === 'awaiting_ack'
			) {
				throw new IntegrationStateError('setup_closed');
			}
			const epoch = safeInteger(control.initialization_epoch, 'initialization epoch') + 1;
			if (!Number.isSafeInteger(epoch)) throw new Error('Initialization epoch exhausted');
			await client.query(
				`UPDATE initialization_credentials
				 SET revoked_at = COALESCE(revoked_at, $1)
				 WHERE consumed_at IS NULL AND revoked_at IS NULL`,
				[input.now]
			);
			await client.query(
				`UPDATE setup_sessions
				 SET revoked_at = COALESCE(revoked_at, $1)
				 WHERE revoked_at IS NULL`,
				[input.now]
			);
			const credential = await client.query<CredentialRow>(
				`INSERT INTO initialization_credentials
				 (epoch, token_hash, issued_at, expires_at)
				 VALUES ($1, $2, $3, $4)
				 RETURNING id, epoch::text`,
				[epoch, input.tokenHash, input.now, input.expiresAt]
			);
			await client.query(
				`UPDATE integration_control
				 SET initialization_epoch = $1
				 WHERE singleton = true`,
				[epoch]
			);
			const row = credential.rows[0];
			if (!row) throw new Error('Unable to issue initialization credential');
			await audit(client, 'integration.setup_token.issue', control.installation_id, input.requestId, {
				epoch
			});
			return { epoch, id: row.id };
		});
	}

	exchangeInitializationCredential(input: {
		credentialHash: Buffer;
		now: Date;
		requestId: string;
		session: RestrictedSessionInsert;
	}): Promise<RestrictedSession> {
		return withTransaction(this.pool, async (client) => {
			const control = await lockControl(client);
			if (
				control.lifecycle !== 'unconfigured' ||
				control.candidate_phase === 'committing' ||
				control.candidate_phase === 'awaiting_ack'
			) {
				throw new IntegrationStateError('setup_closed');
			}
			const credential = await client.query<CredentialRow>(
				`UPDATE initialization_credentials
				 SET consumed_at = $2
				 WHERE token_hash = $1
				   AND consumed_at IS NULL
				   AND revoked_at IS NULL
				   AND expires_at > $2
				 RETURNING id, epoch::text`,
				[input.credentialHash, input.now]
			);
			const consumed = credential.rows[0];
			if (!consumed) throw new IntegrationStateError('invalid_credential');
			const created = await client.query<SessionRow>(
				`INSERT INTO setup_sessions
				 (credential_id, token_hash, csrf_hash, created_at, expires_at)
				 VALUES ($1, $2, $3, $4, $5)
				 RETURNING id, csrf_hash, expires_at`,
				[
					consumed.id,
					input.session.sessionHash,
					input.session.csrfHash,
					input.now,
					input.session.expiresAt
				]
			);
			const row = created.rows[0];
			if (!row) throw new Error('Unable to create setup session');
			await audit(client, 'integration.setup_session.create', control.installation_id, input.requestId, {
				epoch: safeInteger(consumed.epoch, 'credential epoch')
			});
			return { csrfHash: row.csrf_hash, expiresAt: row.expires_at, id: row.id };
		});
	}

	findSetupSession(sessionHash: Buffer, now: Date): Promise<RestrictedSession | undefined> {
		return findRestrictedSession(this.pool, 'setup_sessions', sessionHash, now);
	}

	consumeSetupPairingBundle(input: {
		now: Date;
		requestId: string;
		sessionId: string;
	}): Promise<number> {
		return withTransaction(this.pool, async (client) => {
			const control = await lockControl(client);
			if (
				control.lifecycle !== 'unconfigured' ||
				control.candidate_phase === 'prepared' ||
				control.candidate_phase === 'committing' ||
				control.candidate_phase === 'awaiting_ack'
			) {
				throw new IntegrationStateError('setup_closed');
			}
			const result = await client.query<BundleViewRow>(
				`SELECT credential.id, credential.epoch::text, credential.pairing_bundle_viewed_at
				 FROM setup_sessions AS session
				 JOIN initialization_credentials AS credential ON credential.id = session.credential_id
				 WHERE session.id = $1
				   AND session.revoked_at IS NULL
				   AND session.expires_at > $2
				   AND credential.revoked_at IS NULL
				 FOR UPDATE OF session, credential`,
				[input.sessionId, input.now]
			);
			const credential = result.rows[0];
			if (!credential) throw new IntegrationStateError('invalid_session');
			if (credential.pairing_bundle_viewed_at !== null) {
				throw new IntegrationStateError('pairing_bundle_already_viewed');
			}
			const updated = await client.query(
				`UPDATE initialization_credentials
				 SET pairing_bundle_viewed_at = $2
				 WHERE id = $1 AND pairing_bundle_viewed_at IS NULL`,
				[credential.id, input.now]
			);
			if (updated.rowCount !== 1) {
				throw new IntegrationStateError('pairing_bundle_already_viewed');
			}
			const epoch = safeInteger(credential.epoch, 'credential epoch');
			await audit(client, 'integration.pairing_bundle.view', control.installation_id, input.requestId, {
				epoch
			});
			return epoch;
		});
	}

	recordServiceKeyFingerprints(input: {
		webFingerprint: Buffer;
		workerFingerprint: Buffer;
	}): Promise<void> {
		return withTransaction(this.pool, async (client) => {
			const control = await lockControl(client);
			if (
				control.lifecycle !== 'unconfigured' ||
				control.candidate_phase === 'prepared' ||
				control.candidate_phase === 'committing' ||
				control.candidate_phase === 'awaiting_ack'
			) {
				throw new IntegrationStateError('setup_closed');
			}
			const result = await client.query<{
				pairing_state: 'available' | 'sealed' | 'unverified' | 'viewed';
				web_key_fingerprint: Buffer | null;
				worker_key_fingerprint: Buffer | null;
			}>(
				`SELECT web_key_fingerprint, worker_key_fingerprint, pairing_state
				 FROM integration_secret_state
				 WHERE singleton = true
				 FOR UPDATE`
			);
			const current = result.rows[0];
			if (!current) throw new Error('Integration secret state is unavailable');
			if (current.pairing_state === 'sealed') throw new IntegrationStateError('setup_closed');
			if (
				(current.web_key_fingerprint && !current.web_key_fingerprint.equals(input.webFingerprint)) ||
				(current.worker_key_fingerprint && !current.worker_key_fingerprint.equals(input.workerFingerprint))
			) {
				throw new IntegrationStateError('setup_closed');
			}
			const updated = await client.query(
				`UPDATE integration_secret_state
				 SET web_key_fingerprint = $1,
				     worker_key_fingerprint = $2,
				     pairing_state = 'viewed'
				 WHERE singleton = true AND pairing_state <> 'sealed'`,
				[input.webFingerprint, input.workerFingerprint]
			);
			if (updated.rowCount !== 1) throw new IntegrationStateError('setup_closed');
		});
	}

	async getSetupState(): Promise<SetupState> {
		const control = await this.getControl();
		return {
			addressDraft: await readCandidate(this.pool, control.currentCandidateVersion),
			candidatePhase: control.candidatePhase,
			currentRevision: control.currentRevision,
			lifecycle: control.lifecycle,
			setupOpen:
				control.lifecycle === 'unconfigured' &&
				control.candidatePhase !== 'committing' &&
				control.candidatePhase !== 'awaiting_ack'
		};
	}

	saveSetupAddresses(input: {
		draft: NewAddressDraft;
		expectedVersion: number;
		now: Date;
		requestId: string;
		sessionId: string;
	}): Promise<IntegrationAddressDraft> {
		return withTransaction(this.pool, async (client) => {
			const control = await lockControl(client);
			if (
				control.lifecycle !== 'unconfigured' ||
				control.candidate_phase === 'committing' ||
				control.candidate_phase === 'awaiting_ack'
			) {
				throw new IntegrationStateError('setup_closed');
			}
			const session = await client.query(
				`SELECT 1 FROM setup_sessions
				 WHERE id = $1 AND revoked_at IS NULL AND expires_at > $2
				 FOR UPDATE`,
				[input.sessionId, input.now]
			);
			if (session.rowCount !== 1) throw new IntegrationStateError('invalid_session');
			const saved = await writeAddressDraft(client, control, input.draft, input.expectedVersion);
			await audit(client, 'integration.setup_addresses.update', control.installation_id, input.requestId, {
				candidate_version: saved.version
			});
			return saved;
		});
	}

	issueRecoveryCredential(input: {
		expiresAt: Date;
		now: Date;
		requestId: string;
		tokenHash: Buffer;
	}): Promise<RestrictedCredentialIssue> {
		return withTransaction(this.pool, async (client) => {
			const control = await lockControl(client);
			if (control.lifecycle !== 'paired' || control.current_revision === null) {
				throw new IntegrationStateError('recovery_unavailable');
			}
			if (
				control.candidate_phase === 'probing' ||
				control.candidate_phase === 'prepared' ||
				control.candidate_phase === 'committing' ||
				control.candidate_phase === 'awaiting_ack'
			) {
				throw new IntegrationStateError('candidate_version_conflict');
			}
			await client.query(
				`UPDATE recovery_credentials
				 SET superseded_at = COALESCE(superseded_at, $1)
				 WHERE consumed_at IS NULL AND superseded_at IS NULL`,
				[input.now]
			);
			await client.query(
				`UPDATE recovery_sessions
				 SET revoked_at = COALESCE(revoked_at, $1)
				 WHERE revoked_at IS NULL`,
				[input.now]
			);
			const current = await client.query<{ epoch: string }>(
				'SELECT COALESCE(MAX(epoch), 0)::text AS epoch FROM recovery_credentials'
			);
			const epoch = safeInteger(current.rows[0]?.epoch ?? '0', 'recovery epoch') + 1;
			if (!Number.isSafeInteger(epoch)) throw new Error('Recovery epoch exhausted');
			const credential = await client.query<CredentialRow>(
				`INSERT INTO recovery_credentials
				 (epoch, token_hash, issued_at, expires_at)
				 VALUES ($1, $2, $3, $4)
				 RETURNING id, epoch::text`,
				[epoch, input.tokenHash, input.now, input.expiresAt]
			);
			await client.query(
				`UPDATE integration_control SET break_glass_phase = 'issued' WHERE singleton = true`
			);
			const row = credential.rows[0];
			if (!row) throw new Error('Unable to issue recovery credential');
			await audit(client, 'integration.recovery_token.issue', control.installation_id, input.requestId, {
				epoch
			});
			return { epoch, id: row.id };
		});
	}

	exchangeRecoveryCredential(input: {
		credentialHash: Buffer;
		now: Date;
		requestId: string;
		session: RestrictedSessionInsert;
	}): Promise<RestrictedSession> {
		return withTransaction(this.pool, async (client) => {
			const control = await lockControl(client);
			if (control.lifecycle !== 'paired' || control.current_revision === null) {
				throw new IntegrationStateError('recovery_unavailable');
			}
			const credential = await client.query<CredentialRow>(
				`UPDATE recovery_credentials
				 SET consumed_at = $2
				 WHERE token_hash = $1
				   AND consumed_at IS NULL
				   AND superseded_at IS NULL
				   AND expires_at > $2
				 RETURNING id, epoch::text`,
				[input.credentialHash, input.now]
			);
			const consumed = credential.rows[0];
			if (!consumed) throw new IntegrationStateError('invalid_credential');
			const created = await client.query<SessionRow>(
				`INSERT INTO recovery_sessions
				 (credential_id, token_hash, csrf_hash, created_at, expires_at)
				 VALUES ($1, $2, $3, $4, $5)
				 RETURNING id, csrf_hash, expires_at`,
				[
					consumed.id,
					input.session.sessionHash,
					input.session.csrfHash,
					input.now,
					input.session.expiresAt
				]
			);
			const row = created.rows[0];
			if (!row) throw new Error('Unable to create recovery session');
			await client.query(
				`UPDATE integration_control SET break_glass_phase = 'authenticated' WHERE singleton = true`
			);
			await audit(client, 'integration.recovery_session.create', control.installation_id, input.requestId, {
				epoch: safeInteger(consumed.epoch, 'credential epoch')
			});
			return { csrfHash: row.csrf_hash, expiresAt: row.expires_at, id: row.id };
		});
	}

	findRecoverySession(sessionHash: Buffer, now: Date): Promise<RestrictedSession | undefined> {
		return findRestrictedSession(this.pool, 'recovery_sessions', sessionHash, now);
	}

	async getRecoveryState(): Promise<RecoveryState> {
		const control = await this.getControl();
		if (control.lifecycle !== 'paired' || control.currentRevision === null) {
			throw new IntegrationStateError('recovery_unavailable');
		}
		return {
			addressDraft: await readCandidate(this.pool, control.currentCandidateVersion),
			availability: control.availability,
			breakGlassPhase: control.breakGlassPhase,
			currentRevision: control.currentRevision
		};
	}

	saveRecoveryAddresses(input: {
		draft: NewAddressDraft;
		expectedVersion: number;
		now: Date;
		requestId: string;
		sessionId: string;
	}): Promise<IntegrationAddressDraft> {
		return withTransaction(this.pool, async (client) => {
			const control = await lockControl(client);
			if (control.lifecycle !== 'paired' || control.current_revision === null) {
				throw new IntegrationStateError('recovery_unavailable');
			}
			const session = await client.query(
				`SELECT 1 FROM recovery_sessions
				 WHERE id = $1 AND revoked_at IS NULL AND expires_at > $2
				 FOR UPDATE`,
				[input.sessionId, input.now]
			);
			if (session.rowCount !== 1) throw new IntegrationStateError('invalid_session');
			const saved = await writeAddressDraft(client, control, input.draft, input.expectedVersion);
			await audit(client, 'integration.recovery_addresses.update', control.installation_id, input.requestId, {
				candidate_version: saved.version
			});
			return saved;
		});
	}

	closeSetupForCommit(input: { now: Date; requestId: string; revision: number }): Promise<void> {
		return withTransaction(this.pool, async (client) => {
			const control = await lockControl(client);
			if (control.lifecycle !== 'unconfigured') throw new IntegrationStateError('setup_closed');
			await client.query(
				`UPDATE integration_control
				 SET commit_decision_revision = $1,
				     initialization_closed_at = $2,
				     candidate_phase = 'committing'
				 WHERE singleton = true`,
				[input.revision, input.now]
			);
			await client.query(
				`UPDATE initialization_credentials
				 SET revoked_at = COALESCE(revoked_at, $1)
				 WHERE revoked_at IS NULL`,
				[input.now]
			);
			await client.query(
				`UPDATE setup_sessions
				 SET revoked_at = COALESCE(revoked_at, $1)
				 WHERE revoked_at IS NULL`,
				[input.now]
			);
			await audit(client, 'integration.setup.close', control.installation_id, input.requestId, {
				revision: input.revision
			});
		});
	}
}
