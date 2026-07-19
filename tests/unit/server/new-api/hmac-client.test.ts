import { createHmac } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
	canonicalHmacRequest,
	HmacClientError,
	HmacHttpError,
	NewApiHmacClient,
	SensitiveResponseChunks,
	sha256Hex,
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
	it('clears every sensitive response chunk on success, overflow and concatenation failure', () => {
		const first = Buffer.from('sk-first-raw-chunk');
		const second = Buffer.from('-second');
		const success = new SensitiveResponseChunks();
		expect(success.append(first, 128)).toBe(true);
		expect(success.append(second, 128)).toBe(true);
		const combined = success.concatenate();
		expect(combined.toString('utf8')).toBe('sk-first-raw-chunk-second');
		expect(first.every((byte) => byte === 0)).toBe(true);
		expect(second.every((byte) => byte === 0)).toBe(true);
		combined.fill(0);

		const retained = Buffer.from('retained');
		const overflowing = Buffer.from('overflowing');
		const overflow = new SensitiveResponseChunks();
		expect(overflow.append(retained, retained.byteLength)).toBe(true);
		expect(overflow.append(overflowing, retained.byteLength)).toBe(false);
		expect(retained.every((byte) => byte === 0)).toBe(true);
		expect(overflowing.every((byte) => byte === 0)).toBe(true);

		const failingChunk = Buffer.from('sk-concat-failure');
		const failing = new SensitiveResponseChunks();
		expect(failing.append(failingChunk, 128)).toBe(true);
		const concat = vi.spyOn(Buffer, 'concat').mockImplementationOnce(() => {
			throw new Error('synthetic concat failure');
		});
		expect(() => failing.concatenate()).toThrow('synthetic concat failure');
		expect(failingChunk.every((byte) => byte === 0)).toBe(true);
		concat.mockRestore();
	});

	it('matches the shared TypeScript/Go canonical HMAC vector', async () => {
		const fixture = JSON.parse(
			await readFile(
				resolve(process.cwd(), 'integrations/new-api/fixtures/hmac-golden.json'),
				'utf8'
			)
		) as Record<string, string>;
		const body = Buffer.from(fixture.body ?? '', 'utf8');
		const timestamp = Number(fixture.timestamp);
		const canonical = canonicalHmacRequest(
			fixture.method ?? '',
			fixture.path ?? '',
			timestamp,
			fixture.nonce ?? '',
			fixture.revision ?? '',
			body
		);

		expect(Buffer.byteLength(fixture.secret ?? '')).toBe(32);
		expect(Buffer.from(fixture.nonce ?? '', 'base64url').toString('base64url')).toBe(fixture.nonce);
		expect(sha256Hex(body)).toBe(fixture.body_sha256);
		expect(canonical).toBe(fixture.canonical);
		expect(
			createHmac('sha256', fixture.secret ?? '').update(canonical).digest('hex')
		).toBe(fixture.signature);
	});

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
			revision: 7,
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
		expect(captured?.headers['X-Image-Integration-Revision']).toBe('7');
		expect(captured?.headers['X-Image-Timestamp']).toBe('1700000000');
		expect(captured?.headers['X-Image-Nonce']).toBe(nonce);

		const body = Buffer.from('{"user_id":7}');
		const expectedSignature = createHmac('sha256', secret.value)
				.update(
					canonicalHmacRequest(
						'POST',
						'/api/image-internal/v1/users/verify',
						1_700_000_000,
						nonce,
						7,
						body
					)
				)
			.digest('hex');
		expect(captured?.body).toEqual(body);
		expect(captured?.headers['X-Image-Signature']).toBe(expectedSignature);
	});

	it('signs model readiness as PUT and binds the route to the Web identity and method', async () => {
		const secret = await secretFixture();
		let captured: PinnedRequest | undefined;
		const path = '/api/image-internal/v1/integration/model-readiness';
		const payload = {
			catalog_version: 8,
			enabled_model_count: 1,
			event_id: '11111111-1111-4111-8111-111111111111',
			generated_at: '2026-07-18T10:00:00Z',
			integration_revision: 7,
			ready: true,
			valid_until: '2026-07-18T10:10:00Z'
		};
		const transport = vi.fn(async (request: PinnedRequest) => {
			captured = request;
			return { body: Buffer.from('{"catalog_version":8}'), status: 200 };
		});
		const web = new NewApiHmacClient({
			baseUrl: 'http://new-api:3000',
			nonce: () => nonce,
			now: () => 1_700_000_000_999,
			resolver,
			revision: 7,
			secretFile: secret.path,
			service: 'web',
			transport
		});

		await expect(web.putJson(path, payload)).resolves.toEqual({ catalog_version: 8 });
		expect(captured?.method).toBe('PUT');
		const body = Buffer.from(JSON.stringify(payload));
		expect(captured?.headers['X-Image-Signature']).toBe(
			createHmac('sha256', secret.value)
				.update(canonicalHmacRequest('PUT', path, 1_700_000_000, nonce, 7, body))
				.digest('hex')
		);

		await expect(web.postJson(path, payload)).rejects.toBeInstanceOf(HmacClientError);
		await expect(
			web.putJson('/api/image-internal/v1/users/verify', payload)
		).rejects.toBeInstanceOf(HmacClientError);
		const worker = new NewApiHmacClient({
			baseUrl: 'http://new-api:3000',
			resolver,
			revision: 7,
			secretFile: secret.path,
			service: 'worker',
			transport
		});
		await expect(worker.putJson(path, payload)).rejects.toBeInstanceOf(HmacClientError);
		expect(transport).toHaveBeenCalledTimes(1);
	});

	it('re-reads rotated secret files for every request', async () => {
		const secret = await secretFixture('a'.repeat(32));
		const signatures: string[] = [];
		const client = new NewApiHmacClient({
			baseUrl: 'http://new-api:3000',
			nonce: () => nonce,
			now: () => 1_700_000_000_000,
			resolver,
			revision: 7,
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
			revision: 7,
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
			revision: 7,
			secretFile: secret.path,
			service: 'web',
			transport
		});
		const worker = new NewApiHmacClient({
			baseUrl: 'http://new-api:3000',
			resolver,
			revision: 7,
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

	it('preserves only the allowlisted token IP code from internal error bodies', async () => {
		const secret = await secretFixture();
		const worker = new NewApiHmacClient({
			baseUrl: 'http://new-api:3000',
			resolver,
			revision: 7,
			secretFile: secret.path,
			service: 'worker',
			transport: async () => ({
				body: Buffer.from(
					JSON.stringify({
						error: {
							code: 'token_ip_not_allowed',
							message: 'sk-canary-raw-key-1234567890'
						}
					})
				),
				status: 403
			})
		});

		const error = await worker
			.postJson('/api/image-internal/v1/tokens/key', {})
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(HmacHttpError);
		expect(error).toMatchObject({ code: 'token_ip_not_allowed', status: 403 });
		expect(String(error)).not.toContain('sk-canary');

		const unknownCode = new NewApiHmacClient({
			baseUrl: 'http://new-api:3000',
			resolver,
			revision: 7,
			secretFile: secret.path,
			service: 'worker',
			transport: async () => ({
				body: Buffer.from('{"error":{"code":"raw_upstream_error"}}'),
				status: 403
			})
		});
		const unknownError = await unknownCode
			.postJson('/api/image-internal/v1/tokens/key', {})
			.catch((caught: unknown) => caught);
		expect(unknownError).toBeInstanceOf(HmacHttpError);
		expect((unknownError as HmacHttpError).code).toBeUndefined();
	});

	it('never follows redirects and does not include the response body in errors', async () => {
		const secret = await secretFixture();
		const client = new NewApiHmacClient({
			baseUrl: 'http://new-api:3000',
			resolver,
			revision: 7,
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
			revision: 7,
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
			revision: 7,
			secretFile: secret.path,
			service: 'web',
			timeoutMs: 5,
			transport: () => new Promise(() => undefined)
		});
		await expect(stalled.postJson('/api/image-internal/v1/users/verify', {})).rejects.toBeInstanceOf(
			HmacClientError
		);
	});

	it('uses one deadline for DNS, secret loading, and transport', async () => {
		const transport = vi.fn();
		const stalledDns = new NewApiHmacClient({
			baseUrl: 'http://new-api:3000',
			resolver: () => new Promise(() => undefined),
			revision: 7,
			secretFile: '/unused-secret',
			service: 'web',
			timeoutMs: 5,
			transport
		});
		await expect(
			stalledDns.postJson('/api/image-internal/v1/users/verify', {})
		).rejects.toBeInstanceOf(HmacClientError);
		expect(transport).not.toHaveBeenCalled();

		let resolveSecret!: (secret: Buffer) => void;
		let markSecretStarted!: () => void;
		const secretStarted = new Promise<void>((resolve) => (markSecretStarted = resolve));
		const lateSecret = Buffer.from('s'.repeat(32));
		const stalledSecret = new NewApiHmacClient({
			baseUrl: 'http://new-api:3000',
			resolver,
			revision: 7,
			secretFile: '/late-secret',
			secretReader: () => {
				markSecretStarted();
				return new Promise((resolve) => (resolveSecret = resolve));
			},
			service: 'web',
			timeoutMs: 50,
			transport
		});
		const pendingSecret = stalledSecret.postJson('/api/image-internal/v1/users/verify', {});
		await secretStarted;
		await expect(pendingSecret).rejects.toBeInstanceOf(HmacClientError);
		resolveSecret(lateSecret);
		await new Promise((resolve) => setImmediate(resolve));
		expect(lateSecret.equals(Buffer.alloc(lateSecret.byteLength))).toBe(true);
		expect(transport).not.toHaveBeenCalled();
	});

	it('erases a sensitive response that arrives after the total deadline', async () => {
		const secret = await secretFixture();
		let resolveTransport!: (response: { body: Buffer; status: number }) => void;
		let markTransportStarted!: () => void;
		const transportStarted = new Promise<void>((resolve) => (markTransportStarted = resolve));
		const lateBody = Buffer.from('{"key":"sk-late-sensitive-key-1234567890"}');
		const client = new NewApiHmacClient({
			baseUrl: 'http://new-api:3000',
			resolver,
			revision: 7,
			secretFile: secret.path,
			service: 'worker',
			timeoutMs: 50,
			transport: () => {
				markTransportStarted();
				return new Promise((resolve) => (resolveTransport = resolve));
			}
		});

		const pending = client.postJson('/api/image-internal/v1/tokens/key', {});
		await transportStarted;
		await expect(pending).rejects.toBeInstanceOf(HmacClientError);
		resolveTransport({ body: lateBody, status: 200 });
		await new Promise((resolve) => setImmediate(resolve));
		expect(lateBody.equals(Buffer.alloc(lateBody.byteLength))).toBe(true);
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
			revision: 7,
			secretFile: '/missing-secret',
			service: 'web'
		});
		await expect(client.postJson(path, {})).rejects.toBeInstanceOf(HmacClientError);
	});
});
