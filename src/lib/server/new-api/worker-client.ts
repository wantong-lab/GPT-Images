import * as z from 'zod';

import { modelIdSchema } from '../token/model-capabilities';
import { HmacClientError, HmacHttpError } from './hmac-client';

const INTERNAL_ROOT = '/api/image-internal/v1';
const UUID_V4_OR_V7_PATTERN =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const IMAGE_RELAY_REQUEST_ID_PATTERN = new RegExp(
	`^img_${UUID_V4_OR_V7_PATTERN.source.slice(1, -1)}$`
);
const RAW_TOKEN_KEY_PATTERN = /^sk-[A-Za-z0-9_-]{8,508}$/;

interface WorkerHmacClient {
	postJson(path: string, payload: unknown): Promise<unknown>;
	withJsonResponse<T>(
		path: string,
		payload: unknown,
		consume: (body: Buffer) => T | Promise<T>
	): Promise<T>;
}

const keyResponseSchema = z.strictObject({
	key: z.string().regex(RAW_TOKEN_KEY_PATTERN),
	request_id: z.string().regex(IMAGE_RELAY_REQUEST_ID_PATTERN),
	token_id: z.number().int().safe().positive()
});

const billingBaseSchema = z.strictObject({
	consume_quota: z.number().int().safe().nonnegative(),
	model: modelIdSchema.nullable(),
	net_quota: z.number().int().safe().nonnegative(),
	refund_quota: z.number().int().safe().nonnegative(),
	request_id: z.string().regex(IMAGE_RELAY_REQUEST_ID_PATTERN),
	requested_at: z.string().max(64).nullable(),
	status: z.enum(['not_found', 'settled'])
});

export interface WorkerTokenKeyInput {
	attemptId: string;
	jobId: string;
	requestId: string;
	tokenId: number;
	userId: number;
}

export interface BillingLookupInput {
	requestId: string;
	tokenId: number;
	userId: number;
}

export type BillingLookupResult =
	| Readonly<{
		consumeQuota: number;
		model: string | null;
		netQuota: number;
		refundQuota: number;
		requestedAt: Date;
		status: 'found';
	}>
	| Readonly<{ status: 'not_found' }>;

export class NewApiWorkerUnavailableError extends Error {
	constructor() {
		super('New API Worker service is unavailable');
		this.name = 'NewApiWorkerUnavailableError';
	}
}

export class NewApiWorkerTokenRejectedError extends Error {
	constructor() {
		super('New API Token is not usable');
		this.name = 'NewApiWorkerTokenRejectedError';
	}
}

export class NewApiWorkerTokenIpRejectedError extends Error {
	constructor() {
		super('New API Token IP allowlist rejected the Worker');
		this.name = 'NewApiWorkerTokenIpRejectedError';
	}
}

function validPositiveInteger(value: number): boolean {
	return Number.isSafeInteger(value) && value > 0;
}

function checkedTokenInput(input: WorkerTokenKeyInput): void {
	if (
		!input ||
		!UUID_V4_OR_V7_PATTERN.test(input.attemptId) ||
		!UUID_V4_OR_V7_PATTERN.test(input.jobId) ||
		!IMAGE_RELAY_REQUEST_ID_PATTERN.test(input.requestId) ||
		!validPositiveInteger(input.tokenId) ||
		!validPositiveInteger(input.userId)
	) {
		throw new NewApiWorkerUnavailableError();
	}
}

function checkedBillingInput(input: BillingLookupInput): void {
	if (
		!input ||
		!IMAGE_RELAY_REQUEST_ID_PATTERN.test(input.requestId) ||
		!validPositiveInteger(input.tokenId) ||
		!validPositiveInteger(input.userId)
	) {
		throw new NewApiWorkerUnavailableError();
	}
}

function mapKeyRequestError(error: unknown): Error {
	if (error instanceof HmacHttpError) {
		if (error.status === 403 && error.code === 'token_ip_not_allowed') {
			return new NewApiWorkerTokenIpRejectedError();
		}
		if (error.status === 403 || error.status === 404) return new NewApiWorkerTokenRejectedError();
	}
	return new NewApiWorkerUnavailableError();
}

function parsedJson(body: Buffer): unknown {
	try {
		return JSON.parse(body.toString('utf8')) as unknown;
	} catch {
		throw new NewApiWorkerUnavailableError();
	}
}

export class NewApiWorkerClient {
	constructor(private readonly hmac: WorkerHmacClient) {}

	async withTokenKey<T>(
		input: WorkerTokenKeyInput,
		consume: (key: string) => T | Promise<T>
	): Promise<T> {
		checkedTokenInput(input);
		if (typeof consume !== 'function') throw new NewApiWorkerUnavailableError();

		let responseReceived = false;
		try {
			return await this.hmac.withJsonResponse(
				`${INTERNAL_ROOT}/tokens/key`,
				{
					attempt_id: input.attemptId,
					job_id: input.jobId,
					request_id: input.requestId,
					token_id: input.tokenId,
					user_id: input.userId
				},
				async (body) => {
					responseReceived = true;
					const parsed = keyResponseSchema.safeParse(parsedJson(body));
					if (
						!parsed.success ||
						parsed.data.token_id !== input.tokenId ||
						parsed.data.request_id !== input.requestId
					) {
						throw new NewApiWorkerUnavailableError();
					}

					const key = parsed.data.key;
					try {
						return await consume(key);
					} finally {
						// JS strings cannot be physically zeroed. Removing the parsed object's
						// reference and the HMAC client's Buffer wipe keep the lifetime bounded
						// to this callback and its outbound Authorization header.
						parsed.data.key = '';
					}
				}
			);
		} catch (error) {
			if (responseReceived || error instanceof NewApiWorkerUnavailableError) throw error;
			throw mapKeyRequestError(error);
		}
	}

	async lookupBilling(input: BillingLookupInput): Promise<BillingLookupResult> {
		checkedBillingInput(input);
		let response: unknown;
		try {
			response = await this.hmac.postJson(`${INTERNAL_ROOT}/logs/lookup`, {
				request_id: input.requestId,
				token_id: input.tokenId,
				user_id: input.userId
			});
		} catch (error) {
			if (error instanceof HmacClientError) throw new NewApiWorkerUnavailableError();
			throw new NewApiWorkerUnavailableError();
		}

		const parsed = billingBaseSchema.safeParse(response);
		if (!parsed.success || parsed.data.request_id !== input.requestId) {
			throw new NewApiWorkerUnavailableError();
		}
		if (parsed.data.status === 'not_found') {
			if (
				parsed.data.consume_quota !== 0 ||
				parsed.data.refund_quota !== 0 ||
				parsed.data.net_quota !== 0 ||
				parsed.data.model !== null ||
				parsed.data.requested_at !== null
			) {
				throw new NewApiWorkerUnavailableError();
			}
			return { status: 'not_found' };
		}

		if (
			parsed.data.requested_at === null ||
			parsed.data.net_quota !==
				Math.max(0, parsed.data.consume_quota - parsed.data.refund_quota) ||
			(parsed.data.model === null &&
				(parsed.data.consume_quota !== 0 ||
					parsed.data.refund_quota !== 0 ||
					parsed.data.net_quota !== 0))
		) {
			throw new NewApiWorkerUnavailableError();
		}
		const requestedAt = new Date(parsed.data.requested_at);
		if (
			!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(
				parsed.data.requested_at
			) ||
			!Number.isFinite(requestedAt.getTime())
		) {
			throw new NewApiWorkerUnavailableError();
		}

		return {
			consumeQuota: parsed.data.consume_quota,
			model: parsed.data.model,
			netQuota: parsed.data.net_quota,
			refundQuota: parsed.data.refund_quota,
			requestedAt,
			status: 'found'
		};
	}
}
