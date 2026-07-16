import { describe, expect, it, vi } from 'vitest';

import { HmacHttpError, type NewApiHmacClient } from '$lib/server/new-api/hmac-client';
import {
	NewApiIdentityRejectedError,
	NewApiUnavailableError,
	NewApiWebClient
} from '$lib/server/new-api/web-client';

const request = 'r'.repeat(43);
const state = 's'.repeat(43);
const ticket = 't'.repeat(43);

function clientWith(response: unknown): { client: NewApiWebClient; postJson: ReturnType<typeof vi.fn> } {
	const postJson = vi.fn().mockResolvedValue(response);
	return {
		client: new NewApiWebClient({ postJson } as unknown as NewApiHmacClient),
		postJson
	};
}

describe('New API web identity client', () => {
	it('binds an SSO request to a state hash and a fixed public authorize route', async () => {
		const { client, postJson } = clientWith({
			authorize_url: `https://api.example.test/api/image-sso/authorize?request=${request}&state=${state}`
		});
		await expect(client.prepareSso(request, state)).resolves.toContain('/api/image-sso/authorize?');
		expect(postJson).toHaveBeenCalledWith('/api/image-internal/v1/sso/prepare', {
			request,
			state,
			state_hash: expect.stringMatching(/^[0-9a-f]{64}$/)
		});
	});

	it.each([
		'https://attacker.example/api/image-sso/authorize?request=wrong&state=' + state,
		'https://api.example.test/other?request=' + request + '&state=' + state,
		'https://api.example.test/api/image-sso/authorize?request=' + request + '&state=' + state + '&next=x',
		'https://user:password@api.example.test/api/image-sso/authorize?request=' + request + '&state=' + state,
		'http://api.example.test/api/image-sso/authorize?request=' + request + '&state=' + state
	])('rejects an untrusted authorize URL: %s', async (authorizeUrl) => {
		const { client } = clientWith({ authorize_url: authorizeUrl });
		await expect(client.prepareSso(request, state)).rejects.toBeInstanceOf(NewApiUnavailableError);
	});

	it('accepts only active, schema-valid users and verifies the requested ID', async () => {
		const user = { id: 7, role: 100, status: 1, username: 'root' };
		const exchange = clientWith({ issued_at: '2026-07-16T10:00:00Z', user }).client;
		await expect(exchange.exchangeSso(ticket, state)).resolves.toEqual(user);

		const verifier = clientWith({ user: { ...user, id: 8 } }).client;
		await expect(verifier.verifyUser(7)).rejects.toBeInstanceOf(NewApiIdentityRejectedError);
		const disabled = clientWith({ user: { ...user, status: 0 } }).client;
		await expect(disabled.verifyUser(7)).rejects.toBeInstanceOf(NewApiIdentityRejectedError);
	});

	it('maps identity rejection separately from temporary service failures', async () => {
		const rejected = vi.fn().mockRejectedValue(new HmacHttpError(403));
		const ambiguousUnauthorized = vi.fn().mockRejectedValue(new HmacHttpError(401));
		const unavailable = vi.fn().mockRejectedValue(new HmacHttpError(503));
		await expect(
			new NewApiWebClient({ postJson: rejected } as unknown as NewApiHmacClient).verifyUser(7)
		).rejects.toBeInstanceOf(NewApiIdentityRejectedError);
		await expect(
			new NewApiWebClient({ postJson: ambiguousUnauthorized } as unknown as NewApiHmacClient).verifyUser(7)
		).rejects.toBeInstanceOf(NewApiUnavailableError);
		await expect(
			new NewApiWebClient({ postJson: unavailable } as unknown as NewApiHmacClient).verifyUser(7)
		).rejects.toBeInstanceOf(NewApiUnavailableError);
	});
});
