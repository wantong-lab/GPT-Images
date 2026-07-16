import { describe, expect, it, vi } from 'vitest';

import { HmacClientError, HmacHttpError, type NewApiHmacClient } from '$lib/server/new-api/hmac-client';
import {
	NewApiTokenClient,
	NewApiTokenNotFoundError,
	NewApiTokenOwnerRejectedError,
	NewApiTokenRejectedError,
	NewApiTokenUnavailableError
} from '$lib/server/new-api/token-client';
import { SecretFileError } from '$lib/server/security/secret-file';
import { UrlSecurityError } from '$lib/server/security/urls';

const rawKeyCanary = 'sk-canary-raw-key-1234567890';
const infrastructureFailures: ReadonlyArray<readonly [string, () => unknown]> = [
	['secret-file validation', () => new SecretFileError()],
	['DNS or SSRF pinning', () => new UrlSecurityError(rawKeyCanary)],
	['HMAC transport', () => new HmacClientError(rawKeyCanary)],
	['unexpected transport Error', () => new Error(rawKeyCanary)],
	['non-Error transport rejection', () => rawKeyCanary]
];

function clientWith(response: unknown) {
	const postJson = vi.fn().mockResolvedValue(response);
	return {
		client: new NewApiTokenClient({ postJson } as unknown as NewApiHmacClient),
		postJson
	};
}

function validToken(overrides: Record<string, unknown> = {}) {
	return {
		expires_at: null,
		id: 42,
		masked_key: 'sk-abcd**********wxyz',
		name: '默认密钥',
		remaining_quota: 100_000,
		status: 'enabled',
		unlimited_quota: false,
		...overrides
	};
}

describe('NewApiTokenClient', () => {
	it('requests Token metadata only for the server-selected user and maps the strict response', async () => {
		const { client, postJson } = clientWith({ tokens: [validToken()] });

		await expect(client.listTokens(7)).resolves.toEqual([
			{
				expiresAt: null,
				id: 42,
				maskedKey: 'sk-abcd**********wxyz',
				name: '默认密钥',
				remainingQuota: 100_000,
				status: 'enabled',
				unlimitedQuota: false
			}
		]);
		expect(postJson).toHaveBeenCalledWith('/api/image-internal/v1/tokens/list', { user_id: 7 });
		expect(JSON.stringify(postJson.mock.calls)).not.toContain(rawKeyCanary);
	});

	it.each([
		['a raw-looking masked_key', { tokens: [validToken({ masked_key: rawKeyCanary })] }],
		['a raw Key hidden in the Token name', { tokens: [validToken({ name: `leaked ${rawKeyCanary}` })] }],
		[
			'a raw Key hidden between underscores in the Token name',
			{ tokens: [validToken({ name: `prefix_${rawKeyCanary}_suffix` })] }
		],
		['a Bearer credential hidden in the Token name', { tokens: [validToken({ name: 'Bearer credential-value' })] }],
		['a raw key field', { tokens: [validToken({ key: rawKeyCanary })] }],
		['an unknown envelope field', { tokens: [validToken()], user_id: 8 }],
		['duplicate Token IDs', { tokens: [validToken(), validToken({ name: 'second' })] }],
		['an invalid status', { tokens: [validToken({ status: 'active' })] }],
		['a negative remaining quota', { tokens: [validToken({ remaining_quota: -1 })] }],
		['an unbounded quota', { tokens: [validToken({ remaining_quota: Number.MAX_SAFE_INTEGER + 1 })] }]
	])('rejects schema-invalid metadata containing %s', async (_case, response) => {
		await expect(clientWith(response).client.listTokens(7)).rejects.toBeInstanceOf(
			NewApiTokenUnavailableError
		);
	});

	it('never sends an invalid user ID to New API', async () => {
		const { client, postJson } = clientWith({ tokens: [] });

		for (const userId of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
			await expect(client.listTokens(userId)).rejects.toBeInstanceOf(NewApiTokenOwnerRejectedError);
		}
		expect(postJson).not.toHaveBeenCalled();
	});

	it('requests models with only owner and Token IDs and accepts unique safe model names', async () => {
		const { client, postJson } = clientWith({ models: ['gpt-image-1', 'vendor/image.edit:1'] });

		await expect(client.listModels(7, 42)).resolves.toEqual([
			'gpt-image-1',
			'vendor/image.edit:1'
		]);
		expect(postJson).toHaveBeenCalledWith('/api/image-internal/v1/tokens/models', {
			token_id: 42,
			user_id: 7
		});
	});

	it.each([
		{ models: ['gpt-image-1'], token_id: 42 },
		{ models: ['gpt-image-1', 'gpt-image-1'] },
		{ models: ['../../internal'] },
		{ models: [rawKeyCanary] },
		{ models: [`model_${rawKeyCanary}_suffix`] }
	])('rejects malformed model envelopes without returning their contents', async (response) => {
		await expect(clientWith(response).client.listModels(7, 42)).rejects.toBeInstanceOf(
			NewApiTokenUnavailableError
		);
	});

	it('maps owner, object and infrastructure failures without exposing upstream bodies', async () => {
		const listForbidden = vi.fn().mockRejectedValue(new HmacHttpError(403));
		await expect(
			new NewApiTokenClient({ postJson: listForbidden } as unknown as NewApiHmacClient).listTokens(7)
		).rejects.toBeInstanceOf(NewApiTokenOwnerRejectedError);

		for (const [status, expected] of [
			[404, NewApiTokenNotFoundError],
			[403, NewApiTokenRejectedError],
			[401, NewApiTokenUnavailableError],
			[503, NewApiTokenUnavailableError]
		] as const) {
			const rejected = vi.fn().mockRejectedValue(new HmacHttpError(status));
			await expect(
				new NewApiTokenClient({ postJson: rejected } as unknown as NewApiHmacClient).listModels(7, 42)
			).rejects.toBeInstanceOf(expected);
		}

		const networkFailure = vi.fn().mockRejectedValue(new HmacClientError(rawKeyCanary));
		await expect(
			new NewApiTokenClient({ postJson: networkFailure } as unknown as NewApiHmacClient).listModels(7, 42)
		).rejects.toBeInstanceOf(NewApiTokenUnavailableError);
	});

	it.each(infrastructureFailures)(
		'maps %s failures to a fresh unavailable error without retaining sensitive details',
		async (_case, makeFailure) => {
			const postJson = vi.fn().mockRejectedValue(makeFailure());
			const client = new NewApiTokenClient({ postJson } as unknown as NewApiHmacClient);

			for (const operation of [
				() => client.listTokens(7),
				() => client.listModels(7, 42)
			]) {
				const error = await operation().catch((caught: unknown) => caught);
				expect(error).toBeInstanceOf(NewApiTokenUnavailableError);
				expect(error).toMatchObject({
					message: 'New API Token service is unavailable',
					name: 'NewApiTokenUnavailableError'
				});
				expect(String(error)).not.toContain(rawKeyCanary);
				expect(error).not.toHaveProperty('cause');
			}
		}
	);

	it('maps invalid local Token IDs to not-found without calling New API', async () => {
		const { client, postJson } = clientWith({ models: [] });
		for (const tokenId of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
			await expect(client.listModels(7, tokenId)).rejects.toBeInstanceOf(NewApiTokenNotFoundError);
		}
		expect(postJson).not.toHaveBeenCalled();
	});
});
