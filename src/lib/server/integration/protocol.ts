import { createHash } from 'node:crypto';

import * as z from 'zod';

export const INTEGRATION_PROTOCOL_VERSION = 1 as const;
export const INTEGRATION_PROMOTION_TTL_MS = 10 * 60 * 1_000;

const fingerprintSchema = z.string().regex(/^[a-f0-9]{64}$/);
const opaqueNonceSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const positiveRevisionSchema = z.number().int().positive().safe();
const nullableRevisionSchema = positiveRevisionSchema.nullable();

export const candidateOfferSchema = z.strictObject({
	candidate_phase: z.literal('draft'),
	expected_current_revision: nullableRevisionSchema,
	expires_at: z.iso.datetime({ offset: true }),
	new_api_candidate_version: positiveRevisionSchema,
	new_api_installation_id: z.uuid(),
	offer_id: z.uuid(),
	protocol_version: z.literal(INTEGRATION_PROTOCOL_VERSION),
	svelte_public_url: z.string().trim().min(1).max(2048),
	web_key_fingerprint: fingerprintSchema,
	worker_key_fingerprint: fingerprintSchema
});

export const currentManifestSchema = z.strictObject({
	current_revision: positiveRevisionSchema,
	new_api_candidate_version: positiveRevisionSchema,
	new_api_installation_id: z.uuid(),
	protocol_version: z.literal(INTEGRATION_PROTOCOL_VERSION),
	svelte_public_url: z.string().trim().min(1).max(2048),
	unresolved_candidate: z.boolean(),
	web_key_fingerprint: fingerprintSchema,
	worker_key_fingerprint: fingerprintSchema
});

export const promotionEnvelopeSchema = z.strictObject({
	candidate_digest: fingerprintSchema,
	expected_current_revision: nullableRevisionSchema,
	expires_at: z.iso.datetime({ offset: true }),
	image_candidate_version: positiveRevisionSchema,
	image_installation_id: z.uuid(),
	new_api_candidate_version: positiveRevisionSchema,
	new_api_installation_id: z.uuid(),
	new_api_public_url: z.string().trim().min(1).max(2048),
	new_api_web_url: z.string().trim().min(1).max(2048),
	new_api_worker_url: z.string().trim().min(1).max(2048),
	promotion_id: z.uuid(),
	promotion_nonce: opaqueNonceSchema,
	protocol_version: z.literal(INTEGRATION_PROTOCOL_VERSION),
	revision: positiveRevisionSchema,
	svelte_public_url: z.string().trim().min(1).max(2048),
	web_key_fingerprint: fingerprintSchema,
	worker_key_fingerprint: fingerprintSchema
});

const receiptPhaseSchema = z.enum(['acked', 'committed', 'prepared']);
export const promotionReceiptSchema = z.strictObject({
	candidate_digest: fingerprintSchema,
	phase: receiptPhaseSchema,
	promotion_id: z.uuid(),
	receipt_digest: fingerprintSchema,
	receipt_id: z.uuid(),
	revision: positiveRevisionSchema
});

export const participantStatusSchema = z.strictObject({
	ack_receipt: promotionReceiptSchema.nullable(),
	commit_receipt: promotionReceiptSchema.nullable(),
	phase: z.enum(['absent', 'acked', 'committed', 'prepared']),
	prepare_receipt: promotionReceiptSchema.nullable(),
	promotion_id: z.uuid(),
	revision: positiveRevisionSchema
});

export const integrationProbeResponseSchema = z.strictObject({
	candidate_digest: fingerprintSchema,
	promotion_id: z.uuid(),
	result: z.literal('ok'),
	revision: positiveRevisionSchema
});

export type CandidateOfferWire = z.infer<typeof candidateOfferSchema>;
export type CurrentManifest = z.infer<typeof currentManifestSchema>;
export type IntegrationProbeResponse = z.infer<typeof integrationProbeResponseSchema>;
export type ParticipantStatus = z.infer<typeof participantStatusSchema>;
export type PromotionEnvelope = z.infer<typeof promotionEnvelopeSchema>;
export type PromotionReceipt = z.infer<typeof promotionReceiptSchema>;

export interface CandidateDigestInput {
	expectedCurrentRevision: number | null;
	imageCandidateVersion: number;
	imageInstallationId: string;
	newApiCandidateVersion: number;
	newApiInstallationId: string;
	newApiPublicUrl: string;
	newApiWebUrl: string;
	newApiWorkerUrl: string;
	revision: number;
	sveltePublicUrl: string;
	webKeyFingerprint: string;
	workerKeyFingerprint: string;
}

function digestJson(value: Readonly<Record<string, unknown>>): string {
	return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

export function candidateOfferDigest(offer: CandidateOfferWire): string {
	return digestJson({
		candidate_phase: offer.candidate_phase,
		expected_current_revision: offer.expected_current_revision,
		expires_at: offer.expires_at,
		new_api_candidate_version: offer.new_api_candidate_version,
		new_api_installation_id: offer.new_api_installation_id,
		offer_id: offer.offer_id,
		protocol_version: offer.protocol_version,
		svelte_public_url: offer.svelte_public_url,
		web_key_fingerprint: offer.web_key_fingerprint,
		worker_key_fingerprint: offer.worker_key_fingerprint
	});
}

export function integrationCandidateDigest(input: CandidateDigestInput): string {
	return digestJson({
		expected_acknowledged_revision: input.expectedCurrentRevision,
		image_candidate_version: input.imageCandidateVersion,
		image_installation_id: input.imageInstallationId,
		integration_revision: input.revision,
		new_api_candidate_version: input.newApiCandidateVersion,
		new_api_installation_id: input.newApiInstallationId,
		new_api_public_url: input.newApiPublicUrl,
		new_api_web_url: input.newApiWebUrl,
		new_api_worker_url: input.newApiWorkerUrl,
		protocol_version: INTEGRATION_PROTOCOL_VERSION,
		svelte_public_url: input.sveltePublicUrl,
		web_key_fingerprint: input.webKeyFingerprint,
		worker_key_fingerprint: input.workerKeyFingerprint
	});
}

export function canonicalIntegrationRequest(
	method: string,
	path: string,
	timestamp: number,
	nonce: string,
	revision: number | string,
	body: Uint8Array
): string {
	return `${method.toUpperCase()}\n${path}\n${timestamp}\n${nonce}\n${revision}\n${createHash('sha256').update(body).digest('hex')}`;
}

export function assertMatchingProbe(
	response: IntegrationProbeResponse,
	promotion: PromotionEnvelope
): void {
	if (
		response.promotion_id !== promotion.promotion_id ||
		response.revision !== promotion.revision ||
		response.candidate_digest !== promotion.candidate_digest
	) {
		throw new IntegrationProtocolError();
	}
}

export function assertMatchingReceipt(
	receipt: PromotionReceipt,
	promotion: PromotionEnvelope,
	phase: PromotionReceipt['phase']
): void {
	if (
		receipt.phase !== phase ||
		receipt.promotion_id !== promotion.promotion_id ||
		receipt.revision !== promotion.revision ||
		receipt.candidate_digest !== promotion.candidate_digest
	) {
		throw new IntegrationProtocolError();
	}
}

export class IntegrationProtocolError extends Error {
	constructor() {
		super('Integration protocol response is invalid');
		this.name = 'IntegrationProtocolError';
	}
}
