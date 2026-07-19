import type { Pool, PoolClient } from 'pg';

import { withTransaction } from '../db/transaction';
import { IntegrationStateError } from './errors';
import {
	candidateOfferDigest,
	integrationCandidateDigest,
	promotionReceiptSchema,
	type CandidateOfferWire,
	type CurrentManifest,
	type PromotionEnvelope,
	type PromotionReceipt
} from './protocol';

const ACTIVE_PHASES = ['probing', 'prepared', 'commit_decided', 'committed'] as const;
const PROBE_KINDS = ['public', 'web', 'worker'] as const;

export type PromotionPhase =
	| 'acked'
	| 'commit_decided'
	| 'committed'
	| 'draft'
	| 'expired'
	| 'failed'
	| 'prepared'
	| 'probing';
export type ProbeKind = (typeof PROBE_KINDS)[number];
export type ProbeState = 'expired' | 'failed' | 'leased' | 'pending' | 'succeeded';

interface PromotionRow {
	ack_receipt: unknown | null;
	candidate_digest: Buffer;
	commit_receipt: unknown | null;
	expected_current_revision: string | null;
	expires_at: Date;
	image_installation_id: string;
	local_candidate_version: string;
	new_api_candidate_version: string;
	new_api_installation_id: string;
	pairing_state: 'available' | 'sealed' | 'unverified' | 'viewed';
	phase: PromotionPhase;
	prepare_receipt: unknown | null;
	promotion_id: string;
	promotion_nonce: Buffer;
	public_url: string;
	remote_offer_id: string | null;
	revision: string;
	svelte_public_url: string;
	web_key_fingerprint: Buffer;
	web_url: string;
	worker_key_fingerprint: Buffer;
	worker_url: string;
}

interface ControlBasisRow {
	break_glass_phase: 'authenticated' | 'consumed' | 'expired' | 'inactive' | 'issued';
	candidate_phase: string;
	current_candidate_version: string;
	current_local_candidate_version: string | null;
	current_revision: string | null;
	installation_id: string;
	lifecycle: 'paired' | 'unconfigured';
	public_url: string | null;
	web_key_fingerprint: Buffer | null;
	web_url: string | null;
	worker_key_fingerprint: Buffer | null;
	worker_url: string | null;
}

interface RemoteOfferRow {
	expected_current_revision: string | null;
	expires_at: Date;
	manifest_digest: Buffer;
	new_api_candidate_version: string;
	new_api_installation_id: string;
	offer_id: string;
	phase: 'consumed' | 'expired' | 'received' | 'superseded';
	svelte_public_url: string;
	web_key_fingerprint: Buffer;
	worker_key_fingerprint: Buffer;
}

interface ProbeRow {
	kind: ProbeKind;
	result_code: string | null;
	state: ProbeState;
}

export interface PromotionRecord {
	envelope: PromotionEnvelope;
	pairingState: PromotionRow['pairing_state'];
	phase: PromotionPhase;
	probes: Readonly<Record<ProbeKind, ProbeState>>;
	receipts: {
		ack?: PromotionReceipt;
		commit?: PromotionReceipt;
		prepare?: PromotionReceipt;
	};
	remoteOfferId: string | null;
}

export interface PromotionBasis {
	candidate: {
		publicUrl: string;
		version: number;
		webUrl: string;
		workerUrl: string;
	};
	currentLocalCandidateVersion: number | null;
	currentRevision: number | null;
	imageInstallationId: string;
	lifecycle: 'paired' | 'unconfigured';
	offer: CandidateOfferWire | null;
	webKeyFingerprint: string;
	workerKeyFingerprint: string;
}

export interface WorkerProbeLease {
	leaseOwner: string;
	promotion: PromotionRecord;
}

function safeInteger(value: string | null, field: string): number | null {
	if (value === null) return null;
	const parsed = Number(value);
	if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error(`Invalid ${field}`);
	return parsed;
}

function hex(value: Buffer, field: string): string {
	if (value.byteLength !== 32) throw new Error(`Invalid ${field}`);
	return value.toString('hex');
}

function nonce(value: Buffer): string {
	if (value.byteLength !== 32) throw new Error('Invalid promotion nonce');
	return value.toString('base64url');
}

function receipt(value: unknown | null, phase: PromotionReceipt['phase']): PromotionReceipt | undefined {
	if (value === null) return undefined;
	const parsed = promotionReceiptSchema.safeParse(value);
	if (!parsed.success || parsed.data.phase !== phase) throw new Error('Invalid promotion receipt');
	return parsed.data;
}

function mapPromotion(row: PromotionRow, probeRows: readonly ProbeRow[]): PromotionRecord {
	const probes: Record<ProbeKind, ProbeState> = { public: 'pending', web: 'pending', worker: 'pending' };
	for (const probe of probeRows) probes[probe.kind] = probe.state;
	const revision = safeInteger(row.revision, 'integration revision');
	const localCandidateVersion = safeInteger(row.local_candidate_version, 'candidate version');
	const newApiCandidateVersion = safeInteger(row.new_api_candidate_version, 'New API candidate version');
	if (revision === null || localCandidateVersion === null || newApiCandidateVersion === null) {
		throw new Error('Invalid promotion row');
	}
	return {
		envelope: {
			candidate_digest: hex(row.candidate_digest, 'candidate digest'),
			expected_current_revision: safeInteger(row.expected_current_revision, 'expected revision'),
			expires_at: row.expires_at.toISOString(),
			image_candidate_version: localCandidateVersion,
			image_installation_id: row.image_installation_id,
			new_api_candidate_version: newApiCandidateVersion,
			new_api_installation_id: row.new_api_installation_id,
			new_api_public_url: row.public_url,
			new_api_web_url: row.web_url,
			new_api_worker_url: row.worker_url,
			promotion_id: row.promotion_id,
			promotion_nonce: nonce(row.promotion_nonce),
			protocol_version: 1,
			revision,
			svelte_public_url: row.svelte_public_url,
			web_key_fingerprint: hex(row.web_key_fingerprint, 'Web key fingerprint'),
			worker_key_fingerprint: hex(row.worker_key_fingerprint, 'Worker key fingerprint')
		},
		pairingState: row.pairing_state,
		phase: row.phase,
		probes,
		receipts: {
			ack: receipt(row.ack_receipt, 'acked'),
			commit: receipt(row.commit_receipt, 'committed'),
			prepare: receipt(row.prepare_receipt, 'prepared')
		},
		remoteOfferId: row.remote_offer_id
	};
}

async function lockControl(client: PoolClient): Promise<ControlBasisRow> {
	const result = await client.query<ControlBasisRow>(
		`SELECT control.lifecycle, control.current_revision::text, control.candidate_phase,
		        control.current_candidate_version::text, control.installation_id::text,
		        control.break_glass_phase,
		        candidate.public_url, candidate.web_url, candidate.worker_url,
		        current_revision.local_candidate_version::text AS current_local_candidate_version,
		        secret.web_key_fingerprint, secret.worker_key_fingerprint
		 FROM integration_control AS control
		 LEFT JOIN integration_address_candidates AS candidate
		   ON candidate.version = control.current_candidate_version
		 LEFT JOIN integration_revisions AS current_revision
		   ON current_revision.revision = control.current_revision
		 CROSS JOIN integration_secret_state AS secret
		 WHERE control.singleton = true AND secret.singleton = true
		 FOR UPDATE OF control, secret`
	);
	const row = result.rows[0];
	if (!row) throw new Error('Integration control is unavailable');
	return row;
}

async function audit(
	client: PoolClient,
	action: string,
	targetId: string,
	requestId: string,
	after: Record<string, unknown>
): Promise<void> {
	await client.query(
		`INSERT INTO audit_logs (action, target_type, target_id, after, request_id)
		 VALUES ($1, 'integration', $2, $3::jsonb, $4)`,
		[action, targetId, JSON.stringify(after), requestId]
	);
}

async function readPromotion(
	client: Pool | PoolClient,
	revision?: number
): Promise<PromotionRecord | undefined> {
	const values: unknown[] = [];
	const predicate =
		revision === undefined
			? `revision.phase = ANY($1::text[])`
			: (() => {
					values.push(revision);
					return 'revision.revision = $1';
				})();
	if (revision === undefined) values.push(ACTIVE_PHASES);
	const result = await client.query<PromotionRow>(
		`SELECT revision.revision::text, revision.promotion_id::text,
		        revision.expected_current_revision::text, revision.local_candidate_version::text,
		        revision.new_api_candidate_version::text, revision.new_api_installation_id::text,
		        revision.remote_offer_id::text, revision.svelte_public_url,
		        revision.public_url, revision.web_url, revision.worker_url,
		        revision.candidate_digest, revision.promotion_nonce,
		        revision.web_key_fingerprint, revision.worker_key_fingerprint,
		        revision.phase, revision.prepare_receipt, revision.commit_receipt,
		        revision.ack_receipt, revision.expires_at,
		        control.installation_id::text AS image_installation_id,
		        secret.pairing_state
		 FROM integration_revisions AS revision
		 CROSS JOIN integration_control AS control
		 CROSS JOIN integration_secret_state AS secret
		 WHERE ${predicate} AND control.singleton = true AND secret.singleton = true
		 ORDER BY revision.revision DESC
		 LIMIT 1`,
		values
	);
	const row = result.rows[0];
	if (!row) return undefined;
	const probes = await client.query<ProbeRow>(
		`SELECT kind, state, result_code
		 FROM integration_probe_requests
		 WHERE revision = $1
		 ORDER BY kind`,
		[row.revision]
	);
	return mapPromotion(row, probes.rows);
}

function offerFromRow(row: RemoteOfferRow): CandidateOfferWire {
	const candidateVersion = safeInteger(row.new_api_candidate_version, 'New API candidate version');
	if (candidateVersion === null) throw new Error('Invalid remote offer');
	return {
		candidate_phase: 'draft',
		expected_current_revision: safeInteger(row.expected_current_revision, 'expected revision'),
		expires_at: row.expires_at.toISOString(),
		new_api_candidate_version: candidateVersion,
		new_api_installation_id: row.new_api_installation_id,
		offer_id: row.offer_id,
		protocol_version: 1,
		svelte_public_url: row.svelte_public_url,
		web_key_fingerprint: hex(row.web_key_fingerprint, 'Web key fingerprint'),
		worker_key_fingerprint: hex(row.worker_key_fingerprint, 'Worker key fingerprint')
	};
}

function sameReceipt(left: PromotionReceipt | undefined, right: PromotionReceipt): boolean {
	return Boolean(
		left &&
			left.receipt_id === right.receipt_id &&
			left.receipt_digest === right.receipt_digest &&
			left.candidate_digest === right.candidate_digest &&
			left.promotion_id === right.promotion_id &&
			left.revision === right.revision &&
			left.phase === right.phase
	);
}

function receiptMatchesPromotion(
	receiptValue: PromotionReceipt,
	promotion: PromotionRecord,
	phase: PromotionReceipt['phase']
): boolean {
	return (
		receiptValue.phase === phase &&
		receiptValue.promotion_id === promotion.envelope.promotion_id &&
		receiptValue.revision === promotion.envelope.revision &&
		receiptValue.candidate_digest === promotion.envelope.candidate_digest
	);
}

function requireFingerprintMatch(control: ControlBasisRow, web: string, worker: string): void {
	if (
		!control.web_key_fingerprint ||
		!control.worker_key_fingerprint ||
		hex(control.web_key_fingerprint, 'Web key fingerprint') !== web ||
		hex(control.worker_key_fingerprint, 'Worker key fingerprint') !== worker
	) {
		throw new IntegrationStateError('candidate_offer_conflict');
	}
}

export class IntegrationPromotionRepository {
	constructor(private readonly pool: Pool) {}

	getActivePromotion(): Promise<PromotionRecord | undefined> {
		return readPromotion(this.pool);
	}

	async getPromotion(revision: number): Promise<PromotionRecord | undefined> {
		return readPromotion(this.pool, revision);
	}

	async getPromotionById(promotionId: string): Promise<PromotionRecord | undefined> {
		const result = await this.pool.query<{ revision: string }>(
			`SELECT revision::text
			 FROM integration_revisions
			 WHERE promotion_id = $1`,
			[promotionId]
		);
		const revision = safeInteger(result.rows[0]?.revision ?? null, 'promotion revision');
		return revision === null ? undefined : readPromotion(this.pool, revision);
	}

	async getBasis(now: Date): Promise<PromotionBasis | undefined> {
		const controlResult = await this.pool.query<ControlBasisRow>(
			`SELECT control.lifecycle, control.current_revision::text, control.candidate_phase,
			        control.current_candidate_version::text, control.installation_id::text,
			        control.break_glass_phase,
			        candidate.public_url, candidate.web_url, candidate.worker_url,
			        current_revision.local_candidate_version::text AS current_local_candidate_version,
			        secret.web_key_fingerprint, secret.worker_key_fingerprint
			 FROM integration_control AS control
			 LEFT JOIN integration_address_candidates AS candidate
			   ON candidate.version = control.current_candidate_version
			 LEFT JOIN integration_revisions AS current_revision
			   ON current_revision.revision = control.current_revision
			 CROSS JOIN integration_secret_state AS secret
			 WHERE control.singleton = true AND secret.singleton = true`
		);
		const control = controlResult.rows[0];
		if (
			!control ||
			control.candidate_phase !== 'draft' ||
			!control.public_url ||
			!control.web_url ||
			!control.worker_url ||
			!control.web_key_fingerprint ||
			!control.worker_key_fingerprint
		) {
			return undefined;
		}
		const offerResult = await this.pool.query<RemoteOfferRow>(
			`SELECT offer_id::text, new_api_installation_id::text,
			        new_api_candidate_version::text, expected_current_revision::text,
			        svelte_public_url, web_key_fingerprint, worker_key_fingerprint,
			        manifest_digest, phase, expires_at
			 FROM integration_remote_offers
			 WHERE phase = 'received' AND expires_at > $1
			 ORDER BY new_api_candidate_version DESC, received_at DESC
			 LIMIT 1`,
			[now]
		);
		const currentRevision = safeInteger(control.current_revision, 'current revision');
		const candidateVersion = safeInteger(control.current_candidate_version, 'candidate version');
		if (candidateVersion === null) return undefined;
		return {
			candidate: {
				publicUrl: control.public_url,
				version: candidateVersion,
				webUrl: control.web_url,
				workerUrl: control.worker_url
			},
			currentLocalCandidateVersion: safeInteger(
				control.current_local_candidate_version,
				'current candidate version'
			),
			currentRevision,
			imageInstallationId: control.installation_id,
			lifecycle: control.lifecycle,
			offer: offerResult.rows[0] ? offerFromRow(offerResult.rows[0]) : null,
			webKeyFingerprint: hex(control.web_key_fingerprint, 'Web key fingerprint'),
			workerKeyFingerprint: hex(control.worker_key_fingerprint, 'Worker key fingerprint')
		};
	}

	receiveOffer(input: {
		authenticatedCandidateVersion: number;
		now: Date;
		offer: CandidateOfferWire;
		requestId: string;
	}): Promise<'accepted' | 'duplicate'> {
		return withTransaction(this.pool, async (client) => {
			const control = await lockControl(client);
			if (
				input.authenticatedCandidateVersion !== input.offer.new_api_candidate_version ||
				input.offer.web_key_fingerprint === input.offer.worker_key_fingerprint
			) {
				throw new IntegrationStateError('candidate_offer_conflict');
			}
			const digest = Buffer.from(candidateOfferDigest(input.offer), 'hex');
			const existing = await client.query<RemoteOfferRow>(
				`SELECT offer_id::text, new_api_installation_id::text,
				        new_api_candidate_version::text, expected_current_revision::text,
				        svelte_public_url, web_key_fingerprint, worker_key_fingerprint,
				        manifest_digest, phase, expires_at
				 FROM integration_remote_offers
				 WHERE offer_id = $1 OR
				       (new_api_installation_id = $2 AND new_api_candidate_version = $3)
				 FOR UPDATE`,
				[
					input.offer.offer_id,
					input.offer.new_api_installation_id,
					input.offer.new_api_candidate_version
				]
			);
			for (const row of existing.rows) {
				if (row.offer_id === input.offer.offer_id && row.manifest_digest.equals(digest)) {
					digest.fill(0);
					return 'duplicate';
				}
				digest.fill(0);
				throw new IntegrationStateError('candidate_offer_conflict');
			}
			const expectedRevision = safeInteger(control.current_revision, 'current revision');
			if (input.offer.expected_current_revision !== expectedRevision) {
				digest.fill(0);
				throw new IntegrationStateError('candidate_offer_conflict');
			}
			if (new Date(input.offer.expires_at).getTime() <= input.now.getTime()) {
				digest.fill(0);
				throw new IntegrationStateError('candidate_offer_expired');
			}
			if (control.web_key_fingerprint || control.worker_key_fingerprint) {
				requireFingerprintMatch(
					control,
					input.offer.web_key_fingerprint,
					input.offer.worker_key_fingerprint
				);
			} else if (!control.web_key_fingerprint && !control.worker_key_fingerprint) {
				await client.query(
					`UPDATE integration_secret_state
					 SET web_key_fingerprint = $1,
					     worker_key_fingerprint = $2,
					     pairing_state = 'available'
					 WHERE singleton = true`,
					[
						Buffer.from(input.offer.web_key_fingerprint, 'hex'),
						Buffer.from(input.offer.worker_key_fingerprint, 'hex')
					]
				);
			} else {
				digest.fill(0);
				throw new IntegrationStateError('candidate_offer_conflict');
			}
			if (await readPromotion(client)) {
				digest.fill(0);
				throw new IntegrationStateError('promotion_conflict');
			}
			await client.query(
				`UPDATE integration_remote_offers
				 SET phase = CASE WHEN expires_at <= $1 THEN 'expired' ELSE 'superseded' END
				 WHERE phase = 'received'`,
				[input.now]
			);
			try {
				await client.query(
					`INSERT INTO integration_remote_offers
					 (offer_id, new_api_installation_id, new_api_candidate_version,
					  expected_current_revision, svelte_public_url, web_key_fingerprint,
					  worker_key_fingerprint, manifest_digest, expires_at, received_at)
					 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
					[
						input.offer.offer_id,
						input.offer.new_api_installation_id,
						input.offer.new_api_candidate_version,
						input.offer.expected_current_revision,
						input.offer.svelte_public_url,
						Buffer.from(input.offer.web_key_fingerprint, 'hex'),
						Buffer.from(input.offer.worker_key_fingerprint, 'hex'),
						digest,
						new Date(input.offer.expires_at),
						input.now
					]
				);
			} finally {
				digest.fill(0);
			}
			if (!ACTIVE_PHASES.includes(control.candidate_phase as (typeof ACTIVE_PHASES)[number])) {
				await client.query(
					"UPDATE integration_control SET candidate_phase = 'draft' WHERE singleton = true"
				);
			}
			await audit(client, 'integration.candidate_offer.receive', control.installation_id, input.requestId, {
				new_api_candidate_version: input.offer.new_api_candidate_version,
				offer_id: input.offer.offer_id
			});
			return 'accepted';
		});
	}

	createFromOffer(input: {
		expiresAt: Date;
		now: Date;
		promotionId: string;
		promotionNonce: Buffer;
		requestId: string;
	}): Promise<PromotionRecord> {
		return withTransaction(this.pool, async (client) => {
			const control = await lockControl(client);
			const active = await readPromotion(client);
			if (active) return active;
			if (
				control.candidate_phase !== 'draft' ||
				!control.public_url ||
				!control.web_url ||
				!control.worker_url ||
				!control.web_key_fingerprint ||
				!control.worker_key_fingerprint
			) {
				throw new IntegrationStateError('promotion_not_ready');
			}
			const offerResult = await client.query<RemoteOfferRow>(
				`SELECT offer_id::text, new_api_installation_id::text,
				        new_api_candidate_version::text, expected_current_revision::text,
				        svelte_public_url, web_key_fingerprint, worker_key_fingerprint,
				        manifest_digest, phase, expires_at
				 FROM integration_remote_offers
				 WHERE phase = 'received' AND expires_at > $1
				 ORDER BY new_api_candidate_version DESC, received_at DESC
				 LIMIT 1
				 FOR UPDATE`,
				[input.now]
			);
			const offerRow = offerResult.rows[0];
			if (!offerRow) throw new IntegrationStateError('promotion_not_ready');
			const offer = offerFromRow(offerRow);
			const expectedRevision = safeInteger(control.current_revision, 'current revision');
			if (offer.expected_current_revision !== expectedRevision) {
				throw new IntegrationStateError('candidate_offer_conflict');
			}
			requireFingerprintMatch(control, offer.web_key_fingerprint, offer.worker_key_fingerprint);
			return this.insertPromotion(client, control, {
				expiresAt: new Date(Math.min(input.expiresAt.getTime(), new Date(offer.expires_at).getTime())),
				newApiCandidateVersion: offer.new_api_candidate_version,
				newApiInstallationId: offer.new_api_installation_id,
				now: input.now,
				promotionId: input.promotionId,
				promotionNonce: input.promotionNonce,
				remoteOfferId: offer.offer_id,
				requestId: input.requestId,
				sveltePublicUrl: offer.svelte_public_url
			});
		});
	}

	createFromManifest(input: {
		expiresAt: Date;
		manifest: CurrentManifest;
		now: Date;
		promotionId: string;
		promotionNonce: Buffer;
		requestId: string;
	}): Promise<PromotionRecord> {
		return withTransaction(this.pool, async (client) => {
			const control = await lockControl(client);
			const active = await readPromotion(client);
			if (active) return active;
			const currentRevision = safeInteger(control.current_revision, 'current revision');
			if (
				control.lifecycle !== 'paired' ||
				control.candidate_phase !== 'draft' ||
				currentRevision === null ||
				input.manifest.current_revision !== currentRevision ||
				!control.public_url ||
				!control.web_url ||
				!control.worker_url
			) {
				throw new IntegrationStateError('promotion_not_ready');
			}
			requireFingerprintMatch(
				control,
				input.manifest.web_key_fingerprint,
				input.manifest.worker_key_fingerprint
			);
			return this.insertPromotion(client, control, {
				expiresAt: input.expiresAt,
				newApiCandidateVersion: input.manifest.new_api_candidate_version,
				newApiInstallationId: input.manifest.new_api_installation_id,
				now: input.now,
				promotionId: input.promotionId,
				promotionNonce: input.promotionNonce,
				remoteOfferId: null,
				requestId: input.requestId,
				sveltePublicUrl: input.manifest.svelte_public_url
			});
		});
	}

	private async insertPromotion(
		client: PoolClient,
		control: ControlBasisRow,
		input: {
			expiresAt: Date;
			newApiCandidateVersion: number;
			newApiInstallationId: string;
			now: Date;
			promotionId: string;
			promotionNonce: Buffer;
			remoteOfferId: string | null;
			requestId: string;
			sveltePublicUrl: string;
		}
	): Promise<PromotionRecord> {
		if (
			input.expiresAt.getTime() <= input.now.getTime() ||
			input.promotionNonce.byteLength !== 32 ||
			!control.public_url ||
			!control.web_url ||
			!control.worker_url ||
			!control.web_key_fingerprint ||
			!control.worker_key_fingerprint
		) {
			throw new IntegrationStateError('promotion_not_ready');
		}
		const highWater = await client.query<{ revision: string }>(
			`SELECT GREATEST(
			   COALESCE((SELECT MAX(revision) FROM integration_revisions), 0),
			   COALESCE((SELECT current_revision FROM integration_control WHERE singleton = true), 0)
			 )::text AS revision`
		);
		const previousText = highWater.rows[0]?.revision ?? '0';
		const previous = Number(previousText);
		if (!Number.isSafeInteger(previous) || previous < 0) {
			throw new Error('Invalid revision high-water');
		}
		const revision = previous + 1;
		if (!Number.isSafeInteger(revision)) throw new Error('Integration revision exhausted');
		const candidateVersion = safeInteger(control.current_candidate_version, 'candidate version');
		if (candidateVersion === null) throw new IntegrationStateError('promotion_not_ready');
		const webFingerprint = hex(control.web_key_fingerprint, 'Web key fingerprint');
		const workerFingerprint = hex(control.worker_key_fingerprint, 'Worker key fingerprint');
		const digestHex = integrationCandidateDigest({
			expectedCurrentRevision: safeInteger(control.current_revision, 'current revision'),
			imageCandidateVersion: candidateVersion,
			imageInstallationId: control.installation_id,
			newApiCandidateVersion: input.newApiCandidateVersion,
			newApiInstallationId: input.newApiInstallationId,
			newApiPublicUrl: control.public_url,
			newApiWebUrl: control.web_url,
			newApiWorkerUrl: control.worker_url,
			revision,
			sveltePublicUrl: input.sveltePublicUrl,
			webKeyFingerprint: webFingerprint,
			workerKeyFingerprint: workerFingerprint
		});
		await client.query(
			`INSERT INTO integration_revisions
			 (revision, promotion_id, expected_current_revision, local_candidate_version,
			  remote_offer_id, new_api_installation_id, new_api_candidate_version,
			  svelte_public_url, public_url, web_url, worker_url, candidate_digest,
			  promotion_nonce, web_key_fingerprint, worker_key_fingerprint,
			  phase, expires_at, created_at, updated_at)
			 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
			         $13, $14, $15, 'probing', $16, $17, $17)`,
			[
				revision,
				input.promotionId,
				safeInteger(control.current_revision, 'current revision'),
				candidateVersion,
				input.remoteOfferId,
				input.newApiInstallationId,
				input.newApiCandidateVersion,
				input.sveltePublicUrl,
				control.public_url,
				control.web_url,
				control.worker_url,
				Buffer.from(digestHex, 'hex'),
				input.promotionNonce,
				control.web_key_fingerprint,
				control.worker_key_fingerprint,
				input.expiresAt,
				input.now
			]
		);
		for (const kind of PROBE_KINDS) {
			await client.query(
				`INSERT INTO integration_probe_requests
				 (revision, kind, state, candidate_digest, created_at)
				 VALUES ($1, $2, 'pending', $3, $4)`,
				[revision, kind, Buffer.from(digestHex, 'hex'), input.now]
			);
		}
		if (input.remoteOfferId) {
			await client.query(
				"UPDATE integration_remote_offers SET phase = 'consumed' WHERE offer_id = $1",
				[input.remoteOfferId]
			);
		}
		await client.query(
			"UPDATE integration_control SET candidate_phase = 'probing' WHERE singleton = true"
		);
		await audit(client, 'integration.promotion.create', control.installation_id, input.requestId, {
			candidate_digest: digestHex,
			promotion_id: input.promotionId,
			revision
		});
		const created = await readPromotion(client, revision);
		if (!created) throw new Error('Unable to read created promotion');
		return created;
	}

	async recordProbe(input: {
		kind: 'public' | 'web';
		now: Date;
		requestId: string;
		resultCode?: string;
		revision: number;
		succeeded: boolean;
	}): Promise<void> {
		await withTransaction(this.pool, async (client) => {
			const promotion = await readPromotion(client, input.revision);
			if (!promotion || promotion.phase !== 'probing') throw new IntegrationStateError('promotion_conflict');
			const current = promotion.probes[input.kind];
			const target = input.succeeded ? 'succeeded' : 'failed';
			if (current === target) return;
			if (current !== 'pending' && current !== 'failed') {
				throw new IntegrationStateError('promotion_conflict');
			}
			await client.query(
				`UPDATE integration_probe_requests
				 SET state = $3, result_code = $4, finished_at = $5,
				     lease_owner = NULL, lease_expires_at = NULL
				 WHERE revision = $1 AND kind = $2`,
				[
					input.revision,
					input.kind,
					target,
					input.succeeded ? 'ok' : input.resultCode ?? 'unavailable',
					input.now
				]
			);
			if (!input.succeeded) {
				await client.query(
					"UPDATE integration_control SET candidate_phase = 'failed' WHERE singleton = true"
				);
			}
			await audit(client, 'integration.probe.complete', promotion.envelope.promotion_id, input.requestId, {
				kind: input.kind,
				result: input.succeeded ? 'succeeded' : 'failed',
				revision: input.revision
			});
		});
	}

	leaseWorkerProbe(input: {
		leaseOwner: string;
		leaseUntil: Date;
		now: Date;
	}): Promise<WorkerProbeLease | undefined> {
		return withTransaction(this.pool, async (client) => {
			const selected = await client.query<{ revision: string }>(
				`SELECT probe.revision::text
				 FROM integration_probe_requests AS probe
				 JOIN integration_revisions AS revision ON revision.revision = probe.revision
				 WHERE probe.kind = 'worker'
				   AND revision.phase = 'probing'
				   AND revision.expires_at > $1
				   AND (probe.state = 'pending' OR
				        (probe.state = 'leased' AND probe.lease_expires_at <= $1))
				 ORDER BY probe.created_at, probe.id
				 LIMIT 1
				 FOR UPDATE OF probe SKIP LOCKED`,
				[input.now]
			);
			const revision = safeInteger(selected.rows[0]?.revision ?? null, 'worker probe revision');
			if (revision === null) return undefined;
			await client.query(
				`UPDATE integration_probe_requests
				 SET state = 'leased', lease_owner = $2, lease_expires_at = $3,
				     result_code = NULL, finished_at = NULL
				 WHERE revision = $1 AND kind = 'worker'`,
				[revision, input.leaseOwner, input.leaseUntil]
			);
			const promotion = await readPromotion(client, revision);
			if (!promotion) throw new Error('Worker probe promotion disappeared');
			return { leaseOwner: input.leaseOwner, promotion };
		});
	}

	completeWorkerProbe(input: {
		leaseOwner: string;
		now: Date;
		requestId: string;
		resultCode?: string;
		revision: number;
		succeeded: boolean;
	}): Promise<void> {
		return withTransaction(this.pool, async (client) => {
			const updated = await client.query(
				`UPDATE integration_probe_requests AS probe
				 SET state = $4, result_code = $5, finished_at = $6,
				     lease_owner = NULL, lease_expires_at = NULL
				 FROM integration_revisions AS revision
				 WHERE probe.revision = $1 AND probe.kind = 'worker'
				   AND probe.revision = revision.revision
				   AND revision.phase = 'probing'
				   AND probe.state = 'leased' AND probe.lease_owner = $2
				   AND probe.lease_expires_at > $3`,
				[
					input.revision,
					input.leaseOwner,
					input.now,
					input.succeeded ? 'succeeded' : 'failed',
					input.succeeded ? 'ok' : input.resultCode ?? 'unavailable',
					input.now
				]
			);
			if (updated.rowCount !== 1) throw new IntegrationStateError('promotion_conflict');
			const promotion = await readPromotion(client, input.revision);
			if (!promotion) throw new Error('Worker probe promotion disappeared');
			if (!input.succeeded) {
				await client.query(
					"UPDATE integration_control SET candidate_phase = 'failed' WHERE singleton = true"
				);
			}
			await audit(client, 'integration.probe.complete', promotion.envelope.promotion_id, input.requestId, {
				kind: 'worker',
				result: input.succeeded ? 'succeeded' : 'failed',
				revision: input.revision
			});
		});
	}

	retryFailedProbes(input: { now: Date; requestId: string; revision: number }): Promise<void> {
		return withTransaction(this.pool, async (client) => {
			const promotion = await readPromotion(client, input.revision);
			if (!promotion || promotion.phase !== 'probing') throw new IntegrationStateError('promotion_conflict');
			if (new Date(promotion.envelope.expires_at).getTime() <= input.now.getTime()) {
				throw new IntegrationStateError('promotion_expired');
			}
			await client.query(
				`UPDATE integration_probe_requests
				 SET state = 'pending', result_code = NULL, finished_at = NULL,
				     lease_owner = NULL, lease_expires_at = NULL
				 WHERE revision = $1 AND state = 'failed'`,
				[input.revision]
			);
			await client.query(
				"UPDATE integration_control SET candidate_phase = 'probing' WHERE singleton = true"
			);
			await audit(client, 'integration.probe.retry', promotion.envelope.promotion_id, input.requestId, {
				revision: input.revision
			});
		});
	}

	recordPrepared(input: {
		now: Date;
		receipt: PromotionReceipt;
		requestId: string;
		revision: number;
	}): Promise<void> {
		return withTransaction(this.pool, async (client) => {
			const promotion = await readPromotion(client, input.revision);
			if (!promotion) throw new IntegrationStateError('promotion_conflict');
			if (!receiptMatchesPromotion(input.receipt, promotion, 'prepared')) {
				throw new IntegrationStateError('promotion_conflict');
			}
			if (promotion.phase !== 'probing') {
				if (sameReceipt(promotion.receipts.prepare, input.receipt)) return;
				throw new IntegrationStateError('promotion_conflict');
			}
			if (!Object.values(promotion.probes).every((state) => state === 'succeeded')) {
				throw new IntegrationStateError('promotion_not_ready');
			}
			await client.query(
				`UPDATE integration_revisions
				 SET phase = 'prepared', prepare_receipt = $2::jsonb, updated_at = $3
				 WHERE revision = $1 AND phase = 'probing'`,
				[input.revision, JSON.stringify(input.receipt), input.now]
			);
			await client.query(
				"UPDATE integration_control SET candidate_phase = 'prepared' WHERE singleton = true"
			);
			await audit(client, 'integration.promotion.prepare', promotion.envelope.promotion_id, input.requestId, {
				receipt_digest: input.receipt.receipt_digest,
				revision: input.revision
			});
		});
	}

	decideCommit(input: { now: Date; requestId: string; revision: number }): Promise<void> {
		return withTransaction(this.pool, async (client) => {
			const control = await lockControl(client);
			const promotion = await readPromotion(client, input.revision);
			if (!promotion) throw new IntegrationStateError('promotion_conflict');
			if (promotion.phase === 'commit_decided' || promotion.phase === 'committed') return;
			if (promotion.phase !== 'prepared') throw new IntegrationStateError('promotion_conflict');
			await client.query(
				`UPDATE integration_revisions
				 SET phase = 'commit_decided', commit_decided_at = $2, updated_at = $2
				 WHERE revision = $1 AND phase = 'prepared'`,
				[input.revision, input.now]
			);
			await client.query(
				`UPDATE integration_control
				 SET commit_decision_revision = $1,
				     initialization_closed_at = CASE
				       WHEN lifecycle = 'unconfigured' THEN COALESCE(initialization_closed_at, $2)
				       ELSE initialization_closed_at
				     END,
				     candidate_phase = 'committing'
				 WHERE singleton = true`,
				[input.revision, input.now]
			);
			if (control.lifecycle === 'unconfigured') {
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
			}
			await audit(client, 'integration.promotion.commit_decide', promotion.envelope.promotion_id, input.requestId, {
				revision: input.revision
			});
		});
	}

		recordCommitted(input: {
		now: Date;
		receipt: PromotionReceipt;
		requestId: string;
		revision: number;
	}): Promise<void> {
		return withTransaction(this.pool, async (client) => {
			const promotion = await readPromotion(client, input.revision);
			if (!promotion) throw new IntegrationStateError('promotion_conflict');
			if (!receiptMatchesPromotion(input.receipt, promotion, 'committed')) {
				throw new IntegrationStateError('promotion_conflict');
			}
			if (promotion.phase === 'committed') {
				if (sameReceipt(promotion.receipts.commit, input.receipt)) return;
				throw new IntegrationStateError('promotion_conflict');
			}
			if (promotion.phase !== 'commit_decided') throw new IntegrationStateError('promotion_conflict');
			await client.query(
				`UPDATE integration_revisions
				 SET phase = 'committed', commit_receipt = $2::jsonb, updated_at = $3
				 WHERE revision = $1 AND phase = 'commit_decided'`,
				[input.revision, JSON.stringify(input.receipt), input.now]
			);
			await client.query(
				"UPDATE integration_control SET candidate_phase = 'awaiting_ack' WHERE singleton = true"
			);
			await audit(client, 'integration.promotion.commit', promotion.envelope.promotion_id, input.requestId, {
				receipt_digest: input.receipt.receipt_digest,
				revision: input.revision
			});
		});
	}

	markPairingSealed(input: { now: Date; requestId: string; revision: number }): Promise<void> {
		return withTransaction(this.pool, async (client) => {
			const promotion = await readPromotion(client, input.revision);
			if (!promotion || promotion.phase !== 'committed') {
				throw new IntegrationStateError('promotion_conflict');
			}
			if (promotion.pairingState === 'sealed') return;
			await client.query(
				`UPDATE integration_secret_state
				 SET pairing_state = 'sealed'
				 WHERE singleton = true AND pairing_state IN ('viewed', 'available')`
			);
			await audit(client, 'integration.pairing_bundle.seal', promotion.envelope.promotion_id, input.requestId, {
				revision: input.revision
			});
		});
	}

	finalizeAck(input: {
		now: Date;
		receipt: PromotionReceipt;
		requestId: string;
		revision: number;
	}): Promise<void> {
		return withTransaction(this.pool, async (client) => {
			const control = await lockControl(client);
			const promotion = await readPromotion(client, input.revision);
			if (!promotion) throw new IntegrationStateError('promotion_conflict');
			if (!receiptMatchesPromotion(input.receipt, promotion, 'acked')) {
				throw new IntegrationStateError('promotion_conflict');
			}
			if (promotion.phase === 'acked') {
				if (sameReceipt(promotion.receipts.ack, input.receipt)) return;
				throw new IntegrationStateError('promotion_conflict');
			}
			if (promotion.phase !== 'committed' || !promotion.receipts.commit) {
				throw new IntegrationStateError('promotion_conflict');
			}
			const firstPairing = control.lifecycle === 'unconfigured';
			if (firstPairing && promotion.pairingState !== 'sealed') {
				throw new IntegrationStateError('promotion_not_ready');
			}
			await client.query(
				`UPDATE integration_revisions
				 SET phase = 'acked', ack_receipt = $2::jsonb, updated_at = $3
				 WHERE revision = $1 AND phase = 'committed'`,
				[input.revision, JSON.stringify(input.receipt), input.now]
			);
			const epochResult = await client.query<{ availability_epoch: string }>(
				`UPDATE integration_control
				 SET lifecycle = 'paired', current_revision = $1, candidate_phase = 'none',
				     availability = 'available', availability_epoch = availability_epoch + 1,
				     generation_service_paused = CASE
				       WHEN lifecycle = 'unconfigured' THEN false
				       ELSE generation_service_paused
				     END,
				     break_glass_phase = CASE
				       WHEN break_glass_phase = 'authenticated' THEN 'consumed'
				       ELSE break_glass_phase
				     END
				 WHERE singleton = true
				 RETURNING availability_epoch::text`,
				[input.revision]
			);
			const availabilityEpoch = safeInteger(
				epochResult.rows[0]?.availability_epoch ?? null,
				'availability epoch'
			);
			if (availabilityEpoch === null) throw new Error('Availability epoch was not advanced');
			await client.query(
				`INSERT INTO queue_wakeup_outbox (availability_epoch, created_at)
				 VALUES ($1, $2)
				 ON CONFLICT (availability_epoch) DO NOTHING`,
				[availabilityEpoch, input.now]
			);
			if (control.break_glass_phase === 'authenticated') {
				await client.query(
					`UPDATE recovery_sessions
					 SET revoked_at = COALESCE(revoked_at, $1)
					 WHERE revoked_at IS NULL`,
					[input.now]
				);
			}
			await audit(client, 'integration.promotion.ack', promotion.envelope.promotion_id, input.requestId, {
				availability_epoch: availabilityEpoch,
				receipt_digest: input.receipt.receipt_digest,
				revision: input.revision
			});
		});
	}

	expireUncommitted(input: { now: Date; requestId: string; revision: number }): Promise<boolean> {
		return withTransaction(this.pool, async (client) => {
			const promotion = await readPromotion(client, input.revision);
			if (!promotion || promotion.phase !== 'probing' && promotion.phase !== 'prepared') return false;
			if (new Date(promotion.envelope.expires_at).getTime() > input.now.getTime()) return false;
			await client.query(
				`UPDATE integration_revisions
				 SET phase = 'expired', updated_at = $2
				 WHERE revision = $1 AND phase IN ('probing', 'prepared')`,
				[input.revision, input.now]
			);
			await client.query(
				`UPDATE integration_probe_requests
				 SET state = 'expired', finished_at = $2,
				     lease_owner = NULL, lease_expires_at = NULL
				 WHERE revision = $1 AND state IN ('pending', 'leased', 'failed')`,
				[input.revision, input.now]
			);
			await client.query(
				"UPDATE integration_control SET candidate_phase = 'failed' WHERE singleton = true"
			);
			await audit(client, 'integration.promotion.expire', promotion.envelope.promotion_id, input.requestId, {
				revision: input.revision
			});
			return true;
		});
	}
}
