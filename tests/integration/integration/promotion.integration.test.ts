import { createHash, randomUUID } from 'node:crypto';

import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
	IntegrationPromotionCoordinator,
	IntegrationWorkerProbeRunner
} from '../../../src/lib/server/integration/coordinator';
import {
	IntegrationParticipantError,
	type IntegrationParticipant
} from '../../../src/lib/server/integration/participant-client';
import type {
	CandidateOfferWire,
	CurrentManifest,
	ParticipantStatus,
	PromotionEnvelope,
	PromotionReceipt
} from '../../../src/lib/server/integration/protocol';
import { IntegrationPromotionRepository } from '../../../src/lib/server/integration/promotion-repository';
import { IntegrationRepository } from '../../../src/lib/server/integration/repository';
import { IntegrationService } from '../../../src/lib/server/integration/service';
import { closeDbPool, createDbPool, runMigrations } from '../../../src/lib/server/db';

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const NOW = new Date('2026-07-18T10:00:00.000Z');
const APP_ORIGIN = 'https://images.example.com';
const WEB_KEY = 'a'.repeat(64);
const WORKER_KEY = 'b'.repeat(64);

function token(fill: number): string {
	return Buffer.alloc(32, fill).toString('base64url');
}

function receipt(promotion: PromotionEnvelope, phase: PromotionReceipt['phase']): PromotionReceipt {
	const ids = {
		acked: '33333333-3333-4333-8333-333333333333',
		committed: '22222222-2222-4222-8222-222222222222',
		prepared: '11111111-1111-4111-8111-111111111111'
	};
	return {
		candidate_digest: promotion.candidate_digest,
		phase,
		promotion_id: promotion.promotion_id,
		receipt_digest: createHash('sha256')
			.update(`${phase}:${promotion.promotion_id}:${promotion.candidate_digest}`)
			.digest('hex'),
		receipt_id: ids[phase],
		revision: promotion.revision
	};
}

class CrashRecoverableParticipant implements IntegrationParticipant {
	phase: ParticipantStatus['phase'] = 'absent';
	promotion: PromotionEnvelope | undefined;
	loseAckResponse = true;
	loseCommitResponse = true;

	async probe(promotion: PromotionEnvelope): Promise<void> {
		this.promotion = promotion;
	}

	async prepare(promotion: PromotionEnvelope): Promise<PromotionReceipt> {
		this.promotion = promotion;
		this.phase = 'prepared';
		return receipt(promotion, 'prepared');
	}

	async commit(promotion: PromotionEnvelope): Promise<PromotionReceipt> {
		this.promotion = promotion;
		this.phase = 'committed';
		if (this.loseCommitResponse) {
			this.loseCommitResponse = false;
			throw new IntegrationParticipantError();
		}
		return receipt(promotion, 'committed');
	}

	async ack(promotion: PromotionEnvelope): Promise<PromotionReceipt> {
		this.promotion = promotion;
		this.phase = 'acked';
		if (this.loseAckResponse) {
			this.loseAckResponse = false;
			throw new IntegrationParticipantError();
		}
		return receipt(promotion, 'acked');
	}

	async status(promotion: PromotionEnvelope): Promise<ParticipantStatus> {
		this.promotion = promotion;
		return {
			ack_receipt: this.phase === 'acked' ? receipt(promotion, 'acked') : null,
			commit_receipt:
				this.phase === 'committed' || this.phase === 'acked'
					? receipt(promotion, 'committed')
					: null,
			phase: this.phase,
			prepare_receipt:
				this.phase === 'prepared' || this.phase === 'committed' || this.phase === 'acked'
					? receipt(promotion, 'prepared')
					: null,
			promotion_id: promotion.promotion_id,
			revision: promotion.revision
		};
	}

	manifest(): Promise<CurrentManifest> {
		return Promise.reject(new Error('manifest is not used during initial pairing'));
	}
}

describe('recoverable integration promotion', () => {
	it('requires a dedicated PostgreSQL database', () => {
		if (!testDatabaseUrl) throw new Error('TEST_DATABASE_URL is required for promotion integration tests');
	});

	if (!testDatabaseUrl) return;

	let pool: Pool;

	beforeAll(async () => {
		pool = createDbPool(testDatabaseUrl, { max: 4 });
		await runMigrations(pool, { migrationsDir: 'migrations' });
	});

	beforeEach(async () => {
		await pool.query(
			`TRUNCATE integration_probe_requests, integration_revisions, integration_remote_offers,
			          setup_sessions, initialization_credentials, recovery_sessions,
			          recovery_credentials, integration_address_candidates, queue_wakeup_outbox`
		);
		await pool.query(
			`UPDATE integration_secret_state
			 SET web_key_fingerprint = NULL, worker_key_fingerprint = NULL,
			     pairing_state = 'unverified'
			 WHERE singleton = true`
		);
		await pool.query("DELETE FROM audit_logs WHERE target_type = 'integration'");
		await pool.query(
			`UPDATE integration_control
			 SET lifecycle = 'unconfigured', current_revision = NULL, candidate_phase = 'none',
			     availability = 'unknown', availability_epoch = 0,
			     generation_service_paused = true, current_candidate_version = 0,
			     commit_decision_revision = NULL, initialization_epoch = 0,
			     initialization_closed_at = NULL, break_glass_phase = 'inactive'
			 WHERE singleton = true`
		);
	});

	afterAll(async () => {
		if (pool) await closeDbPool(pool);
	});

	it('resumes one nonce and revision across lost commit/ack responses and process restarts', async () => {
		const bootstrapRepository = new IntegrationRepository(pool);
		const bootstrapTokens = [token(1), token(2), token(3)];
		const bootstrap = new IntegrationService(
			bootstrapRepository,
			() => NOW,
			() => bootstrapTokens.shift() ?? token(9)
		);
		const credential = await bootstrap.issueInitializationCredential(randomUUID());
		const session = await bootstrap.createSetupSession(credential.token, randomUUID());
		const address = 'http://10.20.30.40:3000';
		await bootstrap.saveSetupAddresses({
			addressDraft: { publicUrl: address, webUrl: address, workerUrl: address },
			csrfToken: session.csrfToken,
			expectedVersion: 0,
			requestId: randomUUID(),
			sessionToken: session.sessionToken
		});
		await bootstrapRepository.recordServiceKeyFingerprints({
			webFingerprint: createHash('sha256').update(WEB_KEY).digest(),
			workerFingerprint: createHash('sha256').update(WORKER_KEY).digest()
		});

		const offer: CandidateOfferWire = {
			candidate_phase: 'draft',
			expected_current_revision: null,
			expires_at: new Date(NOW.getTime() + 10 * 60_000).toISOString(),
			new_api_candidate_version: 1,
			new_api_installation_id: 'a14cb66d-347e-48ba-9cb9-869c66dd78b4',
			offer_id: '4aba01ad-2e07-4bef-8032-20e6d05f6765',
			protocol_version: 1,
			svelte_public_url: APP_ORIGIN,
			web_key_fingerprint: createHash('sha256').update(WEB_KEY).digest('hex'),
			worker_key_fingerprint: createHash('sha256').update(WORKER_KEY).digest('hex')
		};
		const repository = new IntegrationPromotionRepository(pool);
		const participant = new CrashRecoverableParticipant();
		const seal = vi.fn().mockResolvedValue(undefined);
		const nonceValue = Buffer.alloc(32, 6);
		const coordinator = () =>
			new IntegrationPromotionCoordinator({
				appOrigin: APP_ORIGIN,
				nonceFactory: () => Buffer.from(nonceValue),
				now: () => NOW,
				pairingAgent: { seal },
				participantFactory: () => participant,
				promotionIdFactory: () => '66ab5f0d-1532-4df1-9916-41b0d0a506b5',
				publicProbe: { probe: vi.fn().mockResolvedValue(undefined) },
				repository,
				webSecretFile: '/unused'
			});

		const activeCoordinator = coordinator();
		await expect(activeCoordinator.receiveOffer(offer, 1, randomUUID())).resolves.toBe('accepted');
		expect(await repository.getActivePromotion()).toBeUndefined();
		await expect(activeCoordinator.start(randomUUID())).resolves.toMatchObject({
			phase: 'probing',
			probes: { public: 'succeeded', web: 'succeeded', worker: 'pending' }
		});
		const pending = await repository.getActivePromotion();
		expect(pending).toMatchObject({
			phase: 'probing',
			probes: { public: 'succeeded', web: 'succeeded', worker: 'pending' }
		});
		expect(pending?.envelope.promotion_nonce).toBe(nonceValue.toString('base64url'));
		const durableNonce = await pool.query<{ nonce: Buffer }>(
			'SELECT promotion_nonce AS nonce FROM integration_revisions WHERE revision = 1'
		);
		expect(durableNonce.rows[0]?.nonce).toEqual(nonceValue);

		const worker = new IntegrationWorkerProbeRunner({
			leaseOwner: 'worker-test',
			now: () => NOW,
			participantFactory: () => participant,
			repository,
			workerSecretFile: '/unused'
		});
		await expect(worker.runOnce(randomUUID())).resolves.toBe(true);

		await expect(coordinator().reconcile(randomUUID())).rejects.toBeInstanceOf(
			IntegrationParticipantError
		);
		expect((await repository.getActivePromotion())?.phase).toBe('commit_decided');
		await expect(bootstrap.issueInitializationCredential(randomUUID())).rejects.toMatchObject({
			code: 'setup_closed'
		});

		await expect(coordinator().reconcile(randomUUID())).rejects.toBeInstanceOf(
			IntegrationParticipantError
		);
		const committed = await repository.getActivePromotion();
		expect(committed).toMatchObject({ pairingState: 'sealed', phase: 'committed' });
		expect(committed?.envelope.promotion_nonce).toBe(nonceValue.toString('base64url'));
		expect(seal).toHaveBeenCalledOnce();

		await expect(coordinator().reconcile(randomUUID())).resolves.toMatchObject({
			phase: 'acked',
			promotionId: '66ab5f0d-1532-4df1-9916-41b0d0a506b5',
			revision: 1
		});
		const current = await bootstrapRepository.getCurrentConfiguration();
		expect(current).toMatchObject({
			availability: 'available',
			generationServicePaused: false,
			publicUrl: address,
			revision: 1,
			sveltePublicUrl: APP_ORIGIN,
			webUrl: address,
			workerUrl: address
		});
		expect(await repository.getActivePromotion()).toBeUndefined();
		expect(await coordinator().reconcile(randomUUID())).toEqual({ phase: 'waiting' });
		expect(seal).toHaveBeenCalledOnce();

		const durable = await pool.query<{
			availability_epoch: string;
			count: string;
			phase: string;
		}>(
			`SELECT control.availability_epoch::text, revision.phase,
			        (SELECT count(*)::text FROM integration_revisions) AS count
			 FROM integration_control AS control
			 JOIN integration_revisions AS revision ON revision.revision = control.current_revision
			 WHERE control.singleton = true`
		);
		expect(durable.rows[0]).toMatchObject({ availability_epoch: '1', count: '1', phase: 'acked' });
	});

	it('acknowledges an exact offer retry after expiry without reviving it', async () => {
		const integrationRepository = new IntegrationRepository(pool);
		await integrationRepository.recordServiceKeyFingerprints({
			webFingerprint: createHash('sha256').update(WEB_KEY).digest(),
			workerFingerprint: createHash('sha256').update(WORKER_KEY).digest()
		});
		const offer: CandidateOfferWire = {
			candidate_phase: 'draft',
			expected_current_revision: null,
			expires_at: new Date(NOW.getTime() + 10 * 60_000).toISOString(),
			new_api_candidate_version: 1,
			new_api_installation_id: 'a14cb66d-347e-48ba-9cb9-869c66dd78b4',
			offer_id: '4aba01ad-2e07-4bef-8032-20e6d05f6765',
			protocol_version: 1,
			svelte_public_url: APP_ORIGIN,
			web_key_fingerprint: createHash('sha256').update(WEB_KEY).digest('hex'),
			worker_key_fingerprint: createHash('sha256').update(WORKER_KEY).digest('hex')
		};
		const repository = new IntegrationPromotionRepository(pool);
		const coordinatorAt = (now: Date) =>
			new IntegrationPromotionCoordinator({
				appOrigin: APP_ORIGIN,
				now: () => now,
				repository,
				webSecretFile: '/unused'
			});

		await expect(coordinatorAt(NOW).receiveOffer(offer, 1, randomUUID())).resolves.toBe(
			'accepted'
		);
		const afterExpiry = new Date(NOW.getTime() + 11 * 60_000);
		await expect(coordinatorAt(afterExpiry).receiveOffer(offer, 1, randomUUID())).resolves.toBe(
			'duplicate'
		);

		const neverAccepted = {
			...offer,
			new_api_candidate_version: 2,
			offer_id: 'ba66dfb4-9d33-4bf7-922e-22dadfef8fc2'
		};
		await expect(
			coordinatorAt(afterExpiry).receiveOffer(neverAccepted, 2, randomUUID())
		).rejects.toMatchObject({ code: 'candidate_offer_expired' });
		const counts = await pool.query<{ offers: string; revisions: string }>(
			`SELECT (SELECT count(*)::text FROM integration_remote_offers) AS offers,
			        (SELECT count(*)::text FROM integration_revisions) AS revisions`
		);
		expect(counts.rows[0]).toEqual({ offers: '1', revisions: '0' });
	});
});
