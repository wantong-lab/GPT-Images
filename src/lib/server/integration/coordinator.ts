import { randomBytes, randomUUID } from 'node:crypto';

import { IntegrationStateError } from './errors';
import type { PairingAgentClient } from './pairing-client';
import {
	IntegrationParticipantError,
	NewApiIntegrationClient,
	type IntegrationParticipant,
	type IntegrationParticipantIdentity
} from './participant-client';
import {
	INTEGRATION_PROMOTION_TTL_MS,
	candidateOfferSchema,
	type CandidateOfferWire,
	type ParticipantStatus,
	type PromotionReceipt
} from './protocol';
import {
	IntegrationPromotionRepository,
	type PromotionRecord
} from './promotion-repository';
import { FetchPublicEntryProbe, type PublicEntryProbe } from './public-probe';

const WORKER_PROBE_LEASE_MS = 30_000;
const MAX_RECONCILIATION_STEPS = 12;

export interface PromotionCoordinatorOptions {
	appOrigin: string;
	now?: () => Date;
	nonceFactory?: () => Buffer;
	pairingAgent?: Pick<PairingAgentClient, 'seal'>;
	participantFactory?: (
		baseUrl: string,
		identity: IntegrationParticipantIdentity
	) => IntegrationParticipant;
	promotionIdFactory?: () => string;
	publicProbe?: PublicEntryProbe;
	repository: IntegrationPromotionRepository;
	webSecretFile: string;
}

export interface PromotionProgress {
	phase: PromotionRecord['phase'] | 'waiting';
	promotionId?: string;
	probes?: PromotionRecord['probes'];
	revision?: number;
}

function requestId(value?: string): string {
	return value ?? randomUUID();
}

function expiresAt(now: Date): Date {
	return new Date(now.getTime() + INTEGRATION_PROMOTION_TTL_MS);
}

function safeOffer(input: unknown, appOrigin: string, now: Date): CandidateOfferWire {
	const parsed = candidateOfferSchema.safeParse(input);
	if (!parsed.success) throw new IntegrationStateError('candidate_offer_conflict');
	let normalized: string;
	try {
		const value = new URL(parsed.data.svelte_public_url);
		if (
			(value.protocol !== 'https:' && value.protocol !== 'http:') ||
			value.username ||
			value.password ||
			value.pathname !== '/' ||
			value.search ||
			value.hash
		) {
			throw new Error('invalid origin');
		}
		normalized = value.origin;
	} catch {
		throw new IntegrationStateError('candidate_offer_conflict');
	}
	const expiry = new Date(parsed.data.expires_at).getTime();
	if (
		normalized !== parsed.data.svelte_public_url ||
		normalized !== appOrigin ||
		expiry > now.getTime() + INTEGRATION_PROMOTION_TTL_MS + 30_000
	) {
		throw new IntegrationStateError('candidate_offer_conflict');
	}
	return parsed.data;
}

function statusReceipt(
	status: ParticipantStatus,
	phase: PromotionReceipt['phase']
): PromotionReceipt | undefined {
	switch (phase) {
		case 'prepared':
			return status.prepare_receipt ?? undefined;
		case 'committed':
			return status.commit_receipt ?? undefined;
		case 'acked':
			return status.ack_receipt ?? undefined;
	}
}

export class IntegrationPromotionCoordinator {
	readonly #appOrigin: string;
	readonly #now: () => Date;
	readonly #nonceFactory: () => Buffer;
	readonly #participantFactory: PromotionCoordinatorOptions['participantFactory'];
	readonly #promotionIdFactory: () => string;
	readonly #publicProbe: PublicEntryProbe;
	#inFlight: Promise<PromotionProgress> | undefined;

	constructor(private readonly options: PromotionCoordinatorOptions) {
		this.#appOrigin = options.appOrigin;
		this.#now = options.now ?? (() => new Date());
		this.#nonceFactory = options.nonceFactory ?? (() => randomBytes(32));
		this.#promotionIdFactory = options.promotionIdFactory ?? randomUUID;
		this.#publicProbe = options.publicProbe ?? new FetchPublicEntryProbe();
		this.#participantFactory =
			options.participantFactory ??
			((baseUrl, identity) =>
				new NewApiIntegrationClient({
					baseUrl,
					identity,
					secretFile: options.webSecretFile
				}));
	}

	async receiveOffer(
		input: unknown,
		authenticatedCandidateVersion: number,
		requestIdValue?: string
	): Promise<'accepted' | 'duplicate'> {
		const now = this.#now();
		const offer = safeOffer(input, this.#appOrigin, now);
		const result = await this.options.repository.receiveOffer({
			authenticatedCandidateVersion,
			now,
			offer,
			requestId: requestId(requestIdValue)
		});
		return result;
	}

	start(requestIdValue?: string): Promise<PromotionProgress> {
		return this.#singleFlight(true, requestIdValue);
	}

	reconcile(requestIdValue?: string): Promise<PromotionProgress> {
		return this.#singleFlight(false, requestIdValue);
	}

	async progress(promotionId: string): Promise<PromotionProgress> {
		const promotion = await this.options.repository.getPromotionById(promotionId);
		if (!promotion) return { phase: 'waiting' };
		return {
			phase: promotion.phase,
			promotionId: promotion.envelope.promotion_id,
			probes: promotion.probes,
			revision: promotion.envelope.revision
		};
	}

	#singleFlight(retryFailed: boolean, requestIdValue?: string): Promise<PromotionProgress> {
		if (this.#inFlight) return this.#inFlight;
		const running = this.#run(retryFailed, requestId(requestIdValue)).finally(() => {
			if (this.#inFlight === running) this.#inFlight = undefined;
		});
		this.#inFlight = running;
		return running;
	}

	async #ensurePromotion(requestIdValue: string): Promise<PromotionRecord | undefined> {
		const active = await this.options.repository.getActivePromotion();
		if (active) return active;
		const basis = await this.options.repository.getBasis(this.#now());
		if (!basis) return undefined;
		if (!basis.offer) {
			if (
				basis.lifecycle !== 'paired' ||
				basis.currentRevision === null ||
				basis.currentLocalCandidateVersion === basis.candidate.version
			) {
				return undefined;
			}
			const manifest = await this.#participantFactory!(basis.candidate.webUrl, 'web').manifest(
				basis.currentRevision
			);
			return this.options.repository.createFromManifest({
				expiresAt: expiresAt(this.#now()),
				manifest,
				now: this.#now(),
				promotionId: this.#promotionIdFactory(),
				promotionNonce: this.#nonceFactory(),
				requestId: requestIdValue
			});
		}
		return this.options.repository.createFromOffer({
			expiresAt: expiresAt(this.#now()),
			now: this.#now(),
			promotionId: this.#promotionIdFactory(),
			promotionNonce: this.#nonceFactory(),
			requestId: requestIdValue
		});
	}

	async #run(retryFailed: boolean, requestIdValue: string): Promise<PromotionProgress> {
		let promotion = await this.#ensurePromotion(requestIdValue);
		if (!promotion) return { phase: 'waiting' };
		if (retryFailed && Object.values(promotion.probes).includes('failed')) {
			await this.options.repository.retryFailedProbes({
				now: this.#now(),
				requestId: requestIdValue,
				revision: promotion.envelope.revision
			});
			promotion = (await this.options.repository.getPromotion(promotion.envelope.revision))!;
		}

		for (let step = 0; step < MAX_RECONCILIATION_STEPS; step += 1) {
			if (
				(promotion.phase === 'probing' || promotion.phase === 'prepared') &&
				new Date(promotion.envelope.expires_at).getTime() <= this.#now().getTime()
			) {
				await this.options.repository.expireUncommitted({
					now: this.#now(),
					requestId: requestIdValue,
					revision: promotion.envelope.revision
				});
					return {
						phase: 'expired',
						promotionId: promotion.envelope.promotion_id,
						revision: promotion.envelope.revision
					};
			}

			if (promotion.phase === 'probing') {
				await this.#runWebOwnedProbes(promotion, requestIdValue);
				promotion = (await this.options.repository.getPromotion(promotion.envelope.revision))!;
				if (Object.values(promotion.probes).includes('failed')) {
					return {
						phase: promotion.phase,
						promotionId: promotion.envelope.promotion_id,
						probes: promotion.probes,
						revision: promotion.envelope.revision
					};
				}
				if (!Object.values(promotion.probes).every((state) => state === 'succeeded')) {
					return {
						phase: promotion.phase,
						promotionId: promotion.envelope.promotion_id,
						probes: promotion.probes,
						revision: promotion.envelope.revision
					};
				}
				const participant = this.#participantFactory!(promotion.envelope.new_api_web_url, 'web');
				const prepared = await participant.prepare(promotion.envelope);
				await this.options.repository.recordPrepared({
					now: this.#now(),
					receipt: prepared,
					requestId: requestIdValue,
					revision: promotion.envelope.revision
				});
				promotion = (await this.options.repository.getPromotion(promotion.envelope.revision))!;
				continue;
			}

			const participant = this.#participantFactory!(promotion.envelope.new_api_web_url, 'web');
			const remoteStatus = await this.#statusOrUndefined(participant, promotion);
			if (remoteStatus) {
				promotion = await this.#applyRemoteStatus(
					promotion,
					remoteStatus,
					requestIdValue
				);
				if (promotion.phase === 'acked') {
					return {
						phase: 'acked',
						promotionId: promotion.envelope.promotion_id,
						revision: promotion.envelope.revision
					};
				}
			}

			if (promotion.phase === 'prepared') {
				await this.options.repository.decideCommit({
					now: this.#now(),
					requestId: requestIdValue,
					revision: promotion.envelope.revision
				});
				promotion = (await this.options.repository.getPromotion(promotion.envelope.revision))!;
				continue;
			}

			if (promotion.phase === 'commit_decided') {
				const prepareReceipt = promotion.receipts.prepare;
				if (!prepareReceipt) throw new IntegrationStateError('promotion_conflict');
				const committed = await participant.commit(promotion.envelope, prepareReceipt);
				await this.options.repository.recordCommitted({
					now: this.#now(),
					receipt: committed,
					requestId: requestIdValue,
					revision: promotion.envelope.revision
				});
				promotion = (await this.options.repository.getPromotion(promotion.envelope.revision))!;
				continue;
			}

			if (promotion.phase === 'committed') {
				await this.#sealFirstPairing(promotion, requestIdValue);
				promotion = (await this.options.repository.getPromotion(promotion.envelope.revision))!;
				const commitReceipt = promotion.receipts.commit;
				if (!commitReceipt) throw new IntegrationStateError('promotion_conflict');
				const ack = await participant.ack(promotion.envelope, commitReceipt);
				await this.options.repository.finalizeAck({
					now: this.#now(),
					receipt: ack,
					requestId: requestIdValue,
					revision: promotion.envelope.revision
				});
				return {
					phase: 'acked',
					promotionId: promotion.envelope.promotion_id,
					revision: promotion.envelope.revision
				};
			}

			return {
				phase: promotion.phase,
				promotionId: promotion.envelope.promotion_id,
				revision: promotion.envelope.revision
			};
		}
		throw new IntegrationStateError('promotion_conflict');
	}

	async #runWebOwnedProbes(promotion: PromotionRecord, requestIdValue: string): Promise<void> {
		const tasks: Promise<void>[] = [];
		if (promotion.probes.public === 'pending') {
			tasks.push(
				this.#publicProbe
					.probe(
						promotion.envelope.new_api_public_url,
						promotion.envelope.svelte_public_url
					)
					.then(() =>
						this.options.repository.recordProbe({
							kind: 'public',
							now: this.#now(),
							requestId: requestIdValue,
							revision: promotion.envelope.revision,
							succeeded: true
						})
					)
					.catch(() =>
						this.options.repository.recordProbe({
							kind: 'public',
							now: this.#now(),
							requestId: requestIdValue,
							resultCode: 'public_entry_unavailable',
							revision: promotion.envelope.revision,
							succeeded: false
						})
					)
			);
		}
		if (promotion.probes.web === 'pending') {
			tasks.push(
				this.#participantFactory!(promotion.envelope.new_api_web_url, 'web')
					.probe(promotion.envelope)
					.then(() =>
						this.options.repository.recordProbe({
							kind: 'web',
							now: this.#now(),
							requestId: requestIdValue,
							revision: promotion.envelope.revision,
							succeeded: true
						})
					)
					.catch(() =>
						this.options.repository.recordProbe({
							kind: 'web',
							now: this.#now(),
							requestId: requestIdValue,
							resultCode: 'web_probe_unavailable',
							revision: promotion.envelope.revision,
							succeeded: false
						})
					)
			);
		}
		await Promise.all(tasks);
	}

	async #statusOrUndefined(
		participant: IntegrationParticipant,
		promotion: PromotionRecord
	): Promise<ParticipantStatus | undefined> {
		try {
			return await participant.status(promotion.envelope);
		} catch (error) {
			if (error instanceof IntegrationParticipantError) return undefined;
			throw error;
		}
	}

	async #applyRemoteStatus(
		promotion: PromotionRecord,
		status: ParticipantStatus,
		requestIdValue: string
	): Promise<PromotionRecord> {
		if (
			promotion.phase === 'commit_decided' &&
			(status.phase === 'committed' || status.phase === 'acked')
		) {
			const committed = statusReceipt(status, 'committed');
			if (!committed) throw new IntegrationStateError('promotion_conflict');
			await this.options.repository.recordCommitted({
				now: this.#now(),
				receipt: committed,
				requestId: requestIdValue,
				revision: promotion.envelope.revision
			});
			promotion = (await this.options.repository.getPromotion(promotion.envelope.revision))!;
		}
		if (promotion.phase === 'committed' && status.phase === 'acked') {
			await this.#sealFirstPairing(promotion, requestIdValue);
			promotion = (await this.options.repository.getPromotion(promotion.envelope.revision))!;
			const ack = statusReceipt(status, 'acked');
			if (!ack) throw new IntegrationStateError('promotion_conflict');
			await this.options.repository.finalizeAck({
				now: this.#now(),
				receipt: ack,
				requestId: requestIdValue,
				revision: promotion.envelope.revision
			});
			return (await this.options.repository.getPromotion(promotion.envelope.revision))!;
		}
		return promotion;
	}

	async #sealFirstPairing(promotion: PromotionRecord, requestIdValue: string): Promise<void> {
		if (promotion.envelope.expected_current_revision !== null || promotion.pairingState === 'sealed') {
			return;
		}
		if (!this.options.pairingAgent) throw new IntegrationStateError('pairing_service_unavailable');
		await this.options.pairingAgent.seal();
		await this.options.repository.markPairingSealed({
			now: this.#now(),
			requestId: requestIdValue,
			revision: promotion.envelope.revision
		});
	}
}

export interface WorkerProbeRunnerOptions {
	leaseOwner: string;
	now?: () => Date;
	participantFactory?: (baseUrl: string) => IntegrationParticipant;
	repository: IntegrationPromotionRepository;
	workerSecretFile: string;
}

export class IntegrationWorkerProbeRunner {
	readonly #now: () => Date;
	readonly #participantFactory: (baseUrl: string) => IntegrationParticipant;

	constructor(private readonly options: WorkerProbeRunnerOptions) {
		this.#now = options.now ?? (() => new Date());
		this.#participantFactory =
			options.participantFactory ??
			((baseUrl) =>
				new NewApiIntegrationClient({
					baseUrl,
					identity: 'worker',
					secretFile: options.workerSecretFile
				}));
	}

	async runOnce(requestIdValue = randomUUID()): Promise<boolean> {
		const now = this.#now();
		const lease = await this.options.repository.leaseWorkerProbe({
			leaseOwner: this.options.leaseOwner,
			leaseUntil: new Date(now.getTime() + WORKER_PROBE_LEASE_MS),
			now
		});
		if (!lease) return false;
		let succeeded = false;
		try {
			await this.#participantFactory(lease.promotion.envelope.new_api_worker_url).probe(
				lease.promotion.envelope
			);
			succeeded = true;
		} finally {
			await this.options.repository.completeWorkerProbe({
				leaseOwner: lease.leaseOwner,
				now: this.#now(),
				requestId: requestIdValue,
				resultCode: succeeded ? undefined : 'worker_probe_unavailable',
				revision: lease.promotion.envelope.revision,
				succeeded
			});
		}
		return true;
	}
}
