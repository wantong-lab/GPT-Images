import { describe, expect, it, vi } from 'vitest';

import { AppError } from '$lib/server/errors';
import {
	NewApiTokenClient,
	NewApiTokenNotFoundError,
	NewApiTokenOwnerRejectedError,
	NewApiTokenRejectedError,
	NewApiTokenUnavailableError,
} from '$lib/server/new-api/token-client';
import type { NewApiHmacClient } from '$lib/server/new-api/hmac-client';
import type { ModelCapability } from '$lib/server/token/model-capabilities';
import { TokenRepositoryUnavailableError, type TokenRepository } from '$lib/server/token/repository';
import { TokenService } from '$lib/server/token/service';
import { UrlSecurityError } from '$lib/server/security/urls';

const capabilities: ModelCapability['capabilities'] = {
	max_reference_images: 10,
	modes: ['generation', 'edit'],
	n: { default: 1, max: 4, min: 1 },
	output_format: ['png', 'webp'],
	quality: ['auto', 'high'],
	schema_version: 1,
	size: ['1024x1024'],
	supports_mask: true
};

function setup() {
	const client = { listModels: vi.fn(), listTokens: vi.fn() };
	const clients = { create: vi.fn().mockResolvedValue(client) };
	const repository = { listEnabledModelCapabilities: vi.fn() };
	return {
		client,
		clients,
		repository,
		service: new TokenService(
			clients as unknown as { create(): Promise<NewApiTokenClient> },
			repository as unknown as TokenRepository
		)
	};
}

describe('TokenService', () => {
	it('serializes only safe Token metadata', async () => {
		const fixture = setup();
		fixture.client.listTokens.mockResolvedValue([
			{
				expiresAt: null,
				id: 42,
				maskedKey: 'sk-abcd**********wxyz',
				name: 'default',
				remainingQuota: 100,
				status: 'enabled',
				unlimitedQuota: false
			}
		]);

		await expect(fixture.service.listTokens(7)).resolves.toEqual([
			{
				expires_at: null,
				id: 42,
				masked_key: 'sk-abcd**********wxyz',
				name: 'default',
				remaining_quota: 100,
				status: 'enabled',
				unlimited_quota: false
			}
		]);
		expect(fixture.client.listTokens).toHaveBeenCalledWith(7);
	});

	it('intersects New API model access with enabled PostgreSQL capabilities in upstream order', async () => {
		const fixture = setup();
		fixture.client.listModels.mockResolvedValue(['model-b', 'model-disabled', 'model-a']);
		fixture.repository.listEnabledModelCapabilities.mockResolvedValue([
			{
				capabilities,
				displayName: 'Model A',
				modelId: 'model-a',
				reservationBytesPerOutput: 50
			},
			{
				capabilities,
				displayName: 'Model B',
				modelId: 'model-b',
				reservationBytesPerOutput: 60
			}
		]);

		await expect(fixture.service.listModels(7, 42)).resolves.toEqual([
			{
				capabilities,
				display_name: 'Model B',
				id: 'model-b',
				reservation_bytes_per_output: 60
			},
			{
				capabilities,
				display_name: 'Model A',
				id: 'model-a',
				reservation_bytes_per_output: 50
			}
		]);
		expect(fixture.client.listModels).toHaveBeenCalledWith(7, 42);
		expect(fixture.repository.listEnabledModelCapabilities).toHaveBeenCalledWith([
			'model-b',
			'model-disabled',
			'model-a'
		]);
	});

	it.each([new NewApiTokenNotFoundError(), new NewApiTokenRejectedError()])(
		'hides missing, foreign and unusable Token objects behind the same 404',
		async (upstreamError) => {
			const fixture = setup();
			fixture.client.listModels.mockRejectedValue(upstreamError);

			await expect(fixture.service.listModels(7, 42)).rejects.toMatchObject({
				code: 'TOKEN_NOT_FOUND',
				status: 404
			});
			expect(fixture.repository.listEnabledModelCapabilities).not.toHaveBeenCalled();
		}
	);

	it('maps a rejected owner separately from an unavailable integration', async () => {
		const rejected = setup();
		rejected.client.listTokens.mockRejectedValue(new NewApiTokenOwnerRejectedError());
		await expect(rejected.service.listTokens(7)).rejects.toMatchObject({
			code: 'USER_DISABLED',
			status: 403
		});

		for (const error of [new NewApiTokenUnavailableError(), new TokenRepositoryUnavailableError()]) {
			const unavailable = setup();
			unavailable.clients.create.mockRejectedValue(error);
			await expect(unavailable.service.listTokens(7)).rejects.toMatchObject({
				code: 'TOKEN_SERVICE_UNAVAILABLE',
				status: 503
			});
		}
	});

	it('maps concrete Token-client infrastructure failures to a safe public 503', async () => {
		const canary = 'sk-infrastructure-canary-1234567890';
		const postJson = vi.fn().mockRejectedValue(new UrlSecurityError(canary));
		const client = new NewApiTokenClient({ postJson } as unknown as NewApiHmacClient);
		const service = new TokenService(
			{ create: vi.fn().mockResolvedValue(client) },
			{ listEnabledModelCapabilities: vi.fn() } as unknown as TokenRepository
		);

		const error = await service.listTokens(7).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(AppError);
		expect(error).toMatchObject({
			code: 'TOKEN_SERVICE_UNAVAILABLE',
			message: '密钥服务暂时不可用。',
			status: 503
		});
		expect(String(error)).not.toContain(canary);
		expect(error).not.toHaveProperty('cause');
	});

	it('does not reinterpret unrelated programming errors as public integration errors', async () => {
		const fixture = setup();
		const error = new Error('programming failure');
		fixture.client.listTokens.mockRejectedValue(error);

		await expect(fixture.service.listTokens(7)).rejects.toBe(error);
		await expect(fixture.service.listTokens(7)).rejects.not.toBeInstanceOf(AppError);
	});
});
