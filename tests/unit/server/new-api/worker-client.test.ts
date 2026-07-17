import { describe, expect, it, vi } from 'vitest';

import { HmacHttpError } from '$lib/server/new-api/hmac-client';
import {
	NewApiWorkerClient,
	NewApiWorkerTokenIpRejectedError,
	NewApiWorkerTokenRejectedError,
	NewApiWorkerUnavailableError
} from '$lib/server/new-api/worker-client';

const requestId = 'img_018f47a2-7b10-7f04-8e50-123456789abc';
const attemptId = '018f47a2-7b10-7f04-8e50-123456789abc';
const jobId = 'f47ac10b-58cc-4372-a567-0e02b2c3d479';

function hmacResponse(value: unknown) {
	const raw = Buffer.from(JSON.stringify(value));
	const withJsonResponseMock = vi.fn();
	const withJsonResponse = async <T>(
		path: string,
		payload: unknown,
		consume: (body: Buffer) => T | Promise<T>
	): Promise<T> => {
		withJsonResponseMock(path, payload, consume);
		try {
			return await consume(raw);
		} finally {
			raw.fill(0);
		}
	};
	return {
		raw,
		hmac: {
			postJson: vi.fn(),
			withJsonResponse
		},
		withJsonResponseMock
	};
}

describe('NewApiWorkerClient', () => {
	it('keeps a raw Token Key inside the callback and validates its attempt binding', async () => {
		const fixture = hmacResponse({
			key: 'sk-worker-secret-1234567890',
			request_id: requestId,
			token_id: 42
		});
		const client = new NewApiWorkerClient(fixture.hmac);

		await expect(
			client.withTokenKey(
				{ attemptId, jobId, requestId, tokenId: 42, userId: 7 },
				async (key) => {
					expect(key).toBe('sk-worker-secret-1234567890');
					return 'used';
				}
			)
		).resolves.toBe('used');
		expect(fixture.withJsonResponseMock).toHaveBeenCalledWith(
			'/api/image-internal/v1/tokens/key',
			{
				attempt_id: attemptId,
				job_id: jobId,
				request_id: requestId,
				token_id: 42,
				user_id: 7
			},
			expect.any(Function)
		);
		expect(fixture.raw.every((byte) => byte === 0)).toBe(true);
	});

	it('rejects mismatched or unsafe Key responses without exposing the Key', async () => {
		for (const response of [
			{ key: 'sk-worker-secret-1234567890', request_id: 'other-request', token_id: 42 },
			{ key: 'sk-worker-secret-1234567890', request_id: requestId, token_id: 43 },
			{ key: 'Bearer raw-secret', request_id: requestId, token_id: 42 }
		]) {
			const fixture = hmacResponse(response);
			const client = new NewApiWorkerClient(fixture.hmac);
			const error = await client
				.withTokenKey(
					{ attemptId, jobId, requestId, tokenId: 42, userId: 7 },
					async () => undefined
				)
				.catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(NewApiWorkerUnavailableError);
			expect(String(error)).not.toContain('worker-secret');
		}
	});

	it('maps IP allowlist and Token rejection separately', async () => {
		const ipClient = new NewApiWorkerClient({
			postJson: vi.fn(),
			withJsonResponse: vi.fn(async () => {
				throw new HmacHttpError(403, 'token_ip_not_allowed');
			})
		});
		await expect(
			ipClient.withTokenKey(
				{ attemptId, jobId, requestId, tokenId: 42, userId: 7 },
				async () => undefined
			)
		).rejects.toBeInstanceOf(NewApiWorkerTokenIpRejectedError);

		const rejected = new NewApiWorkerClient({
			postJson: vi.fn(),
			withJsonResponse: vi.fn(async () => {
				throw new HmacHttpError(404);
			})
		});
		await expect(
			rejected.withTokenKey(
				{ attemptId, jobId, requestId, tokenId: 42, userId: 7 },
				async () => undefined
			)
		).rejects.toBeInstanceOf(NewApiWorkerTokenRejectedError);
	});

	it('strictly validates settled and late billing summaries', async () => {
		const hmac = {
			withJsonResponse: vi.fn(),
			postJson: vi
				.fn()
				.mockResolvedValueOnce({
					consume_quota: 120,
					model: 'gpt-image-1',
					net_quota: 70,
					refund_quota: 50,
					request_id: requestId,
					requested_at: '2026-07-17T01:02:03Z',
					status: 'settled'
				})
				.mockResolvedValueOnce({
					consume_quota: 0,
					model: null,
					net_quota: 0,
					refund_quota: 0,
					request_id: requestId,
					requested_at: '2026-07-17T01:02:04Z',
					status: 'settled'
				})
				.mockResolvedValueOnce({
					consume_quota: 0,
					model: null,
					net_quota: 0,
					refund_quota: 0,
					request_id: requestId,
					requested_at: null,
					status: 'not_found'
				})
		};
		const client = new NewApiWorkerClient(hmac);

		await expect(client.lookupBilling({ requestId, tokenId: 42, userId: 7 })).resolves.toEqual({
			consumeQuota: 120,
			model: 'gpt-image-1',
			netQuota: 70,
			refundQuota: 50,
			requestedAt: new Date('2026-07-17T01:02:03Z'),
			status: 'found'
		});
		await expect(client.lookupBilling({ requestId, tokenId: 42, userId: 7 })).resolves.toEqual({
			consumeQuota: 0,
			model: null,
			netQuota: 0,
			refundQuota: 0,
			requestedAt: new Date('2026-07-17T01:02:04Z'),
			status: 'found'
		});
		await expect(client.lookupBilling({ requestId, tokenId: 42, userId: 7 })).resolves.toEqual({
			status: 'not_found'
		});
	});

	it('rejects a settled null model when any billing amount is non-zero', async () => {
		const hmac = {
			withJsonResponse: vi.fn(),
			postJson: vi.fn(async () => ({
				consume_quota: 1,
				model: null,
				net_quota: 1,
				refund_quota: 0,
				request_id: requestId,
				requested_at: '2026-07-17T01:02:03Z',
				status: 'settled'
			}))
		};
		await expect(
			new NewApiWorkerClient(hmac).lookupBilling({ requestId, tokenId: 42, userId: 7 })
		).rejects.toBeInstanceOf(NewApiWorkerUnavailableError);
	});

	it('fails closed on inconsistent billing arithmetic or identities', async () => {
		const hmac = {
			withJsonResponse: vi.fn(),
			postJson: vi.fn(async () => ({
				consume_quota: 120,
				model: 'gpt-image-1',
				net_quota: 120,
				refund_quota: 50,
				request_id: requestId,
				requested_at: '2026-07-17T01:02:03Z',
				status: 'settled'
			}))
		};
		await expect(
			new NewApiWorkerClient(hmac).lookupBilling({ requestId, tokenId: 42, userId: 7 })
		).rejects.toBeInstanceOf(NewApiWorkerUnavailableError);
	});
});
