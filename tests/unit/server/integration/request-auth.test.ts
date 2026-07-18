import { createHmac } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import {
	IntegrationAuthenticationError,
	IntegrationRequestAuthenticator
} from '$lib/server/integration/request-auth';
import { canonicalIntegrationRequest } from '$lib/server/integration/protocol';

const PATH = '/api/v1/integration/candidate-offers';
const NOW = 1_752_836_400_000;
const NONCE = Buffer.alloc(32, 7).toString('base64url');

function signedRequest(secret: Buffer, body: Buffer, revision = 0): Request {
	const timestamp = Math.floor(NOW / 1_000);
	const revisionHeader = revision === 0 ? 'candidate-offer:7' : String(revision);
	const canonicalRevision = revision === 0 ? 'candidate-offer:7' : revision;
	const signature = createHmac('sha256', secret)
		.update(canonicalIntegrationRequest('POST', PATH, timestamp, NONCE, canonicalRevision, body))
		.digest('hex');
	return new Request(`https://images.example.com${PATH}`, {
		body: body.toString('utf8'),
		headers: {
			'Content-Length': String(body.byteLength),
			'Content-Type': 'application/json',
			'X-Image-Integration-Revision': revisionHeader,
			'X-Image-Nonce': NONCE,
			'X-Image-Service': 'web',
			'X-Image-Signature': signature,
			'X-Image-Timestamp': String(timestamp)
		},
		method: 'POST'
	});
}

describe('candidate offer request authentication', () => {
	it('verifies the exact body and claims the request nonce once', async () => {
		const originalSecret = Buffer.from('ab'.repeat(32));
		let loadedSecret: Buffer | undefined;
		const claim = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
		const authenticator = new IntegrationRequestAuthenticator({
			now: () => NOW,
			replayStore: { claim },
			secretFile: '/run/image-keys/web/image_sso_hmac',
			secretReader: async () => {
				loadedSecret = Buffer.from(originalSecret);
				return loadedSecret;
			}
		});
		const body = Buffer.from('{"protocol_version":1}');
		await expect(authenticator.verify(signedRequest(originalSecret, body), body, PATH)).resolves.toEqual({
			kind: 'candidate-offer',
			version: 7
		});
		expect(claim).toHaveBeenCalledWith(expect.stringMatching(/^[a-f0-9]{64}$/), 60);
		expect(loadedSecret?.every((byte) => byte === 0)).toBe(true);
		await expect(authenticator.verify(signedRequest(originalSecret, body), body, PATH)).rejects.toBeInstanceOf(
			IntegrationAuthenticationError
		);
	});

	it('fails before replay storage when the signature or revision binding changes', async () => {
		const secret = Buffer.from('cd'.repeat(32));
		const claim = vi.fn().mockResolvedValue(true);
		const authenticator = new IntegrationRequestAuthenticator({
			now: () => NOW,
			replayStore: { claim },
			secretFile: '/secret',
			secretReader: async () => Buffer.from(secret)
		});
		const body = Buffer.from('{}');
		const request = signedRequest(secret, body, 4);
		request.headers.set('X-Image-Integration-Revision', '5');
		await expect(authenticator.verify(request, body, PATH)).rejects.toBeInstanceOf(
			IntegrationAuthenticationError
		);
		expect(claim).not.toHaveBeenCalled();
	});
});
