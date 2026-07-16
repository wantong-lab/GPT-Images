import { createHmac } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
	canonicalHmacRequest,
	HmacClientError,
	HmacHttpError,
	NewApiHmacClient,
	type PinnedRequest
} from '$lib/server/new-api/hmac-client';

const directories: string[] = [];
const nonce = 'n'.repeat(43);
const resolver = async () => [{ address: '10.20.0.9', family: 4 as const }];

async function secretFixture(value = 's'.repeat(32)): Promise<{ path: string; value: string }> {
	const directory = await mkdtemp(join(tmpdir(), 'gpt-images-hmac-'));
	directories.push(directory);
	const path = join(directory, 'secret');
	await writeFile(path, value, { mode: 0o600 });
	return { path, value };
}

afterEach(async () => {
	await Promise.all(directories.splice(0).map((directory) => rm(directory, { force: true, recursive: true })));
});

describe('New API HMAC client', () => {
	it('builds the exact canonical request and pins the verified IP', async () => {
		const secret = await secretFixture();
		let captured: PinnedRequest | undefined;
		const transport = vi.fn(async (request: PinnedRequest) => {
			captured = request;
			return { body: Buffer.from('{"ok":true}'), status: 200 };
		});
		const client = new NewApiHmacClient({
			baseUrl: 'https://new-api:8443',
			nonce: () => nonce,
			now: () => 1_700_000_000_999,
			resolver,
			secretFile: secret.path,
			service: 'web',
			transport
		});

		await expect(client.postJson('/api/image-internal/v1/users/verify', { user_id: 7 })).resolves.toEqual({
			ok: true
		});
		expect(captured?.target).toMatchObject({
			address: '10.20.0.9',
			requestHost: 'new-api:8443',
			serverName: 'new-api'
		});
		expect(captured?.headers['X-Image-Service']).toBe('web');
		expect(captured?.headers['X-Image-Timestamp']).toBe('1700000000');
		expect(captured?.headers['X-Image-Nonce']).toBe(nonce);

		const body = Buffer.from('{"user_id":7}');
		const expectedSignature = createHmac('sha256', secret.value)
			.update(canonicalHmacRequest('POST', '/api/image-internal/v1/users/verify', 1_700_000_000, nonce, body))
			.digest('hex');
		expect(captured?.body).toEqual(body);
		expect(captured?.headers['X-Image-Signature']).toBe(expectedSignature);
	});

	it('re-reads rotated secret files for every request', async () => {
		const secret = await secretFixture('a'.repeat(32));
		const signatures: string[] = [];
		const client = new NewApiHmacClient({
			baseUrl: 'http://new-api:3000',
			nonce: () => nonce,
			now: () => 1_700_000_000_000,
			resolver,
			secretFile: secret.path,
			service: 'worker',
			transport: async (request) => {
				signatures.push(request.headers['X-Image-Signature'] ?? '');
				return { body: Buffer.from('{}'), status: 200 };
			}
		});

		await client.postJson('/api/image-internal/v1/tokens/key', { token_id: 1 });
		await writeFile(secret.path, 'b'.repeat(32), { mode: 0o600 });
		await client.postJson('/api/image-internal/v1/tokens/key', { token_id: 1 });
		expect(signatures).toHaveLength(2);
		expect(signatures[0]).not.toBe(signatures[1]);
	});

	it('rejects public or mixed DNS before the transport sees a request', async () => {
		const secret = await secretFixture();
		const transport = vi.fn();
		const client = new NewApiHmacClient({
			baseUrl: 'http://new-api:3000',
			resolver: async () => [
				{ address: '10.0.0.2', family: 4 },
				{ address: '203.0.113.2', family: 4 }
			],
			secretFile: secret.path,
			service: 'web',
			transport
		});
		await expect(client.postJson('/api/image-internal/v1/users/verify', {})).rejects.toThrow();
		expect(transport).not.toHaveBeenCalled();
	});

	it('enforces separate web and worker endpoint permissions', async () => {
		const secret = await secretFixture();
		const transport = vi.fn();
		const web = new NewApiHmacClient({
			baseUrl: 'http://new-api:3000',
			resolver,
			secretFile: secret.path,
			service: 'web',
			transport
		});
		const worker = new NewApiHmacClient({
			baseUrl: 'http://new-api:3000',
			resolver,
			secretFile: secret.path,
			service: 'worker',
			transport
		});
		await expect(web.postJson('/api/image-internal/v1/tokens/key', {})).rejects.toBeInstanceOf(
			HmacClientError
		);
		await expect(worker.postJson('/api/image-internal/v1/users/verify', {})).rejects.toBeInstanceOf(
			HmacClientError
		);
		expect(transport).not.toHaveBeenCalled();
	});

	it('never follows redirects and does not include the response body in errors', async () => {
		const secret = await secretFixture();
		const client = new NewApiHmacClient({
			baseUrl: 'http://new-api:3000',
			resolver,
			secretFile: secret.path,
			service: 'web',
			transport: async () => ({ body: Buffer.from('sk-secret-response'), status: 302 })
		});
		const error = await client
			.postJson('/api/image-internal/v1/users/verify', {})
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(HmacHttpError);
		expect((error as HmacHttpError).status).toBe(302);
		expect(String(error)).not.toContain('sk-secret-response');
	});

	it('enforces response and total time limits', async () => {
		const secret = await secretFixture();
		const oversized = new NewApiHmacClient({
			baseUrl: 'http://new-api:3000',
			maxResponseBytes: 4,
			resolver,
			secretFile: secret.path,
			service: 'web',
			transport: async () => ({ body: Buffer.from('12345'), status: 200 })
		});
		await expect(oversized.postJson('/api/image-internal/v1/users/verify', {})).rejects.toBeInstanceOf(
			HmacClientError
		);

		const stalled = new NewApiHmacClient({
			baseUrl: 'http://new-api:3000',
			resolver,
			secretFile: secret.path,
			service: 'web',
			timeoutMs: 5,
			transport: () => new Promise(() => undefined)
		});
		await expect(stalled.postJson('/api/image-internal/v1/users/verify', {})).rejects.toBeInstanceOf(
			HmacClientError
		);
	});

	it.each([
		'/v1/users/verify',
		'/api/image-internal/v1/../admin',
		'/api/image-internal/v1/%2e%2e/admin',
		'/api/image-internal/v1/users/verify?target=other',
		'/api/image-internal/v1/users\\verify'
	])('rejects an unapproved path before reading a secret: %s', async (path) => {
		const client = new NewApiHmacClient({
			baseUrl: 'http://new-api:3000',
			resolver,
			secretFile: '/missing-secret',
			service: 'web'
		});
		await expect(client.postJson(path, {})).rejects.toBeInstanceOf(HmacClientError);
	});
});
