import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
	IntegrationParticipantError,
	NewApiIntegrationClient,
	type IntegrationPinnedTransport
} from '$lib/server/integration/participant-client';
import {
	canonicalIntegrationRequest,
	promotionEnvelopeSchema,
	promotionReceiptSchema,
	type PromotionEnvelope
} from '$lib/server/integration/protocol';

const promotion: PromotionEnvelope = {
	candidate_digest: 'd'.repeat(64),
	expected_current_revision: null,
	expires_at: '2026-07-18T10:10:00.000Z',
	image_candidate_version: 2,
	image_installation_id: '77549f01-71f7-43d7-ac4c-a3b80b1f0ee2',
	new_api_candidate_version: 4,
	new_api_installation_id: '398cddc6-f12d-4134-84ef-468a26598483',
	new_api_public_url: 'https://new-api.example.com',
	new_api_web_url: 'http://10.20.30.40:3000',
	new_api_worker_url: 'http://10.20.30.41:3000',
	promotion_id: '66ab5f0d-1532-4df1-9916-41b0d0a506b5',
	promotion_nonce: Buffer.alloc(32, 5).toString('base64url'),
	protocol_version: 1,
	revision: 8,
	svelte_public_url: 'https://images.example.com',
	web_key_fingerprint: 'a'.repeat(64),
	worker_key_fingerprint: 'b'.repeat(64)
};

describe('New API integration participant client', () => {
	it('signs the promotion revision and accepts a strictly bound probe response', async () => {
		const secret = Buffer.from('ab'.repeat(32));
		const nonce = Buffer.alloc(32, 9).toString('base64url');
		const transport = vi.fn<IntegrationPinnedTransport>(async (request) => {
			expect(request.method).toBe('POST');
			expect(request.path).toBe('/api/image-internal/v1/integration/probe/web');
			const timestamp = Number(request.headers['X-Image-Timestamp']);
			expect(request.headers['X-Image-Integration-Revision']).toBe('8');
			expect(request.headers['X-Image-Signature']).toBe(
				createHmac('sha256', secret)
					.update(
						canonicalIntegrationRequest(
							'POST',
							request.path,
							timestamp,
							nonce,
							promotion.revision,
							request.body
						)
					)
					.digest('hex')
			);
			return {
				body: Buffer.from(
					JSON.stringify({
						candidate_digest: promotion.candidate_digest,
						promotion_id: promotion.promotion_id,
						result: 'ok',
						revision: promotion.revision
					})
				),
				status: 200
			};
		});
		const client = new NewApiIntegrationClient({
			baseUrl: promotion.new_api_web_url,
			identity: 'web',
			nonce: () => nonce,
			now: () => 1_752_836_400_000,
			resolver: async () => [{ address: '10.20.30.40', family: 4 }],
			secretFile: '/secret',
			secretReader: async () => Buffer.from(secret),
			transport
		});
		await expect(client.probe(promotion)).resolves.toBeUndefined();
	});

	it('uses the exact prepare, commit, ack, and GET current-manifest wire schemas', async () => {
		const fixture = JSON.parse(
			await readFile(
				resolve(process.cwd(), 'integrations/new-api/fixtures/integration-protocol-golden.json'),
				'utf8'
			)
		) as Record<string, unknown>;
		const goldenPromotion = promotionEnvelopeSchema.parse(fixture.promotion);
		const prepared = promotionReceiptSchema.parse(fixture.prepare_receipt);
		const committed = promotionReceiptSchema.parse(fixture.commit_receipt);
		const acked = promotionReceiptSchema.parse(fixture.ack_receipt);
		const transport = vi.fn<IntegrationPinnedTransport>(async (request) => {
			if (request.path === '/api/image-internal/v1/integration/current-manifest') {
				expect(request.method).toBe('GET');
				expect(request.body).toHaveLength(0);
				expect(request.headers['Content-Type']).toBeUndefined();
				expect(request.headers['Content-Length']).toBeUndefined();
			} else {
				expect(request.method).toBe('POST');
			}
			const body = request.body.byteLength > 0 ? (JSON.parse(request.body.toString('utf8')) as unknown) : undefined;
			switch (request.path) {
				case '/api/image-internal/v1/integration/prepare':
					expect(body).toEqual(goldenPromotion);
					return { body: Buffer.from(JSON.stringify(prepared)), status: 200 };
				case '/api/image-internal/v1/integration/commit':
					expect(body).toEqual({ prepare_receipt: prepared, promotion: goldenPromotion });
					return { body: Buffer.from(JSON.stringify(committed)), status: 200 };
				case '/api/image-internal/v1/integration/ack':
					expect(body).toEqual({ commit_receipt: committed, promotion: goldenPromotion });
					return { body: Buffer.from(JSON.stringify(acked)), status: 200 };
				case '/api/image-internal/v1/integration/current-manifest':
					expect(body).toBeUndefined();
					return {
						body: Buffer.from(
							JSON.stringify({
								current_revision: 8,
								new_api_candidate_version: 4,
								new_api_installation_id: goldenPromotion.new_api_installation_id,
								protocol_version: 1,
								svelte_public_url: goldenPromotion.svelte_public_url,
								unresolved_candidate: false,
								web_key_fingerprint: goldenPromotion.web_key_fingerprint,
								worker_key_fingerprint: goldenPromotion.worker_key_fingerprint
							})
						),
						status: 200
					};
				default:
					throw new Error(`unexpected participant path: ${request.path}`);
			}
		});
		const client = new NewApiIntegrationClient({
			baseUrl: promotion.new_api_web_url,
			identity: 'web',
			resolver: async () => [{ address: '10.20.30.40', family: 4 }],
			secretFile: '/secret',
			secretReader: async () => Buffer.from('ab'.repeat(32)),
			transport
		});

		await expect(client.prepare(goldenPromotion)).resolves.toEqual(prepared);
		await expect(client.commit(goldenPromotion, prepared)).resolves.toEqual(committed);
		await expect(client.ack(goldenPromotion, committed)).resolves.toEqual(acked);
		await expect(client.manifest(8)).resolves.toMatchObject({ current_revision: 8 });
	});

	it('rejects a response for a different digest and worker access to Web phases', async () => {
		const response = {
			body: Buffer.from(
				JSON.stringify({
					candidate_digest: 'e'.repeat(64),
					promotion_id: promotion.promotion_id,
					result: 'ok',
					revision: promotion.revision
				})
			),
			status: 200
		};
		const transport = vi.fn().mockResolvedValue(response);
		const worker = new NewApiIntegrationClient({
			baseUrl: promotion.new_api_worker_url,
			identity: 'worker',
			resolver: async () => [{ address: '10.20.30.41', family: 4 }],
			secretFile: '/secret',
			secretReader: async () => Buffer.from('ab'.repeat(32)),
			transport
		});
		await expect(worker.probe(promotion)).rejects.toThrow();
		expect(transport).toHaveBeenCalledWith(
			expect.objectContaining({ path: '/api/image-internal/v1/integration/probe/worker' })
		);
		await expect(worker.prepare(promotion)).rejects.toBeInstanceOf(IntegrationParticipantError);
	});
});
