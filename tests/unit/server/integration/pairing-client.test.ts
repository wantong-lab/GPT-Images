import { createHash, createHmac } from 'node:crypto';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
	PairingAgentClient,
	PairingAgentError
} from '$lib/server/integration/pairing-client';

const temporaryDirectories: string[] = [];

async function secretFile(): Promise<{ path: string; secret: string }> {
	const directory = await mkdtemp(join(tmpdir(), 'gpt-images-pairing-client-'));
	temporaryDirectories.push(directory);
	const path = join(directory, 'web-key');
	const secret = 'ab'.repeat(32);
	await writeFile(path, secret, { mode: 0o400 });
	await chmod(path, 0o400);
	return { path, secret };
}

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { force: true, recursive: true })));
});

describe('pairing agent client', () => {
	it('signs a bounded one-time view request and accepts only the strict key bundle', async () => {
		const fixture = await secretFile();
		const body = JSON.stringify({ web_service_key: 'a'.repeat(64), worker_service_key: 'b'.repeat(64) });
		const request = vi.fn<typeof fetch>(async (url, init) => {
			expect(String(url)).toBe('http://pairing-agent:3100/v1/pairing-bundle');
			const requestBody = Buffer.from(init?.body as Buffer);
			const headers = new Headers(init?.headers);
			const timestamp = headers.get('X-Image-Pairing-Timestamp');
			const nonce = headers.get('X-Image-Pairing-Nonce');
			const canonical = `POST\n/v1/pairing-bundle\n${timestamp}\n${nonce}\n${createHash('sha256').update(requestBody).digest('hex')}`;
			expect(headers.get('X-Image-Pairing-Signature')).toBe(
				createHmac('sha256', fixture.secret).update(canonical).digest('hex')
			);
			expect(JSON.parse(requestBody.toString('utf8'))).toEqual({ action: 'view', epoch: 7 });
			return new Response(body, {
				headers: { 'Content-Length': String(Buffer.byteLength(body)) },
				status: 200
			});
		});
		const client = new PairingAgentClient(
			'http://pairing-agent:3100',
			fixture.path,
			request,
			() => 1_752_836_400_000,
			() => Buffer.alloc(32, 7).toString('base64url')
		);
		await expect(client.view(7)).resolves.toEqual({
			webServiceKey: 'a'.repeat(64),
			workerServiceKey: 'b'.repeat(64)
		});
	});

	it('maps an already-viewed epoch and rejects malformed or unbounded responses', async () => {
		const fixture = await secretFile();
		const alreadyViewed = new PairingAgentClient(
			'http://pairing-agent:3100',
			fixture.path,
			vi.fn<typeof fetch>().mockResolvedValue(new Response('{}', { status: 410 }))
		);
		await expect(alreadyViewed.view(1)).rejects.toMatchObject({ code: 'already_viewed' });

		const malformed = new PairingAgentClient(
			'http://pairing-agent:3100',
			fixture.path,
			vi.fn<typeof fetch>().mockResolvedValue(
				new Response(JSON.stringify({ web_service_key: 'a'.repeat(64) }), {
					headers: { 'Content-Length': '999999' },
					status: 200
				})
			)
		);
		await expect(malformed.view(1)).rejects.toBeInstanceOf(PairingAgentError);
	});
});
