import * as z from 'zod';

import { containsSensitiveText, isSafeExternalText } from '../security/sensitive-text';
import { HmacHttpError, type NewApiHmacClient } from './hmac-client';

const INTERNAL_ROOT = '/api/image-internal/v1';
const MAX_TOKENS = 10_000;
const SAFE_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,254}$/;
const MASKED_KEY = /^sk-[A-Za-z0-9_-]{0,4}\*{4,10}[A-Za-z0-9_-]{0,4}$/;
const tokenStatusSchema = z.enum(['disabled', 'enabled', 'exhausted', 'expired']);

const tokenMetadataSchema = z.strictObject({
	expires_at: z.number().int().safe().nonnegative().nullable(),
	id: z.number().int().safe().positive(),
	masked_key: z.string().max(25).regex(MASKED_KEY),
	name: z
		.string()
		.min(1)
		.max(255)
		.refine(isSafeExternalText),
	remaining_quota: z.number().int().safe().nonnegative(),
	status: tokenStatusSchema,
	unlimited_quota: z.boolean()
});

const tokenListSchema = z
	.strictObject({ tokens: z.array(tokenMetadataSchema).max(MAX_TOKENS) })
	.superRefine(({ tokens }, context) => {
		const ids = new Set<number>();
		for (const token of tokens) {
			if (ids.has(token.id)) {
				context.addIssue({ code: 'custom', message: 'duplicate token id', path: ['tokens'] });
				return;
			}
			ids.add(token.id);
		}
	});

const modelIdSchema = z
	.string()
	.regex(SAFE_MODEL_ID)
	.refine((value) => !containsSensitiveText(value));
const tokenModelsSchema = z
	.strictObject({ models: z.array(modelIdSchema).max(MAX_TOKENS) })
	.superRefine(({ models }, context) => {
		if (new Set(models).size !== models.length) {
			context.addIssue({ code: 'custom', message: 'duplicate model id', path: ['models'] });
		}
	});

export type NewApiTokenStatus = z.infer<typeof tokenStatusSchema>;

export interface NewApiTokenMetadata {
	expiresAt: number | null;
	id: number;
	maskedKey: string;
	name: string;
	remainingQuota: number;
	status: NewApiTokenStatus;
	unlimitedQuota: boolean;
}

export class NewApiTokenOwnerRejectedError extends Error {
	constructor() {
		super('New API rejected the Token owner');
		this.name = 'NewApiTokenOwnerRejectedError';
	}
}

export class NewApiTokenNotFoundError extends Error {
	constructor() {
		super('New API Token was not found');
		this.name = 'NewApiTokenNotFoundError';
	}
}

export class NewApiTokenRejectedError extends Error {
	constructor() {
		super('New API Token is not usable');
		this.name = 'NewApiTokenRejectedError';
	}
}

export class NewApiTokenUnavailableError extends Error {
	constructor() {
		super('New API Token service is unavailable');
		this.name = 'NewApiTokenUnavailableError';
	}
}

function assertUserId(userId: number): void {
	if (!Number.isSafeInteger(userId) || userId <= 0) throw new NewApiTokenOwnerRejectedError();
}

function assertTokenId(tokenId: number): void {
	if (!Number.isSafeInteger(tokenId) || tokenId <= 0) throw new NewApiTokenNotFoundError();
}

export class NewApiTokenClient {
	constructor(private readonly hmac: NewApiHmacClient) {}

	async #listRequest(path: string, payload: unknown): Promise<unknown> {
		try {
			return await this.hmac.postJson(path, payload);
		} catch (error) {
			if (error instanceof HmacHttpError && error.status === 403) {
				throw new NewApiTokenOwnerRejectedError();
			}
			throw new NewApiTokenUnavailableError();
		}
	}

	async #modelsRequest(path: string, payload: unknown): Promise<unknown> {
		try {
			return await this.hmac.postJson(path, payload);
		} catch (error) {
			if (error instanceof HmacHttpError && error.status === 404) {
				throw new NewApiTokenNotFoundError();
			}
			if (error instanceof HmacHttpError && error.status === 403) {
				throw new NewApiTokenRejectedError();
			}
			throw new NewApiTokenUnavailableError();
		}
	}

	async listTokens(userId: number): Promise<NewApiTokenMetadata[]> {
		assertUserId(userId);
		const parsed = tokenListSchema.safeParse(
			await this.#listRequest(`${INTERNAL_ROOT}/tokens/list`, { user_id: userId })
		);
		if (!parsed.success) throw new NewApiTokenUnavailableError();

		return parsed.data.tokens.map((token) => ({
			expiresAt: token.expires_at,
			id: token.id,
			maskedKey: token.masked_key,
			name: token.name,
			remainingQuota: token.remaining_quota,
			status: token.status,
			unlimitedQuota: token.unlimited_quota
		}));
	}

	async listModels(userId: number, tokenId: number): Promise<string[]> {
		assertUserId(userId);
		assertTokenId(tokenId);
		const parsed = tokenModelsSchema.safeParse(
			await this.#modelsRequest(`${INTERNAL_ROOT}/tokens/models`, {
				token_id: tokenId,
				user_id: userId
			})
		);
		if (!parsed.success) throw new NewApiTokenUnavailableError();
		return [...parsed.data.models];
	}
}
