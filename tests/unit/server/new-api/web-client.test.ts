import { describe, expect, it, vi } from 'vitest';

import { HmacHttpError, type NewApiHmacClient } from '$lib/server/new-api/hmac-client';
import {
	NewApiIdentityRejectedError,
	NewApiSessionBindingRejectedError,
	NewApiUnavailableError,
	NewApiWebClient
} from '$lib/server/new-api/web-client';

const request = 'r'.repeat(43);
const state = 's'.repeat(43);
const ticket = 't'.repeat(43);
const sessionBinding = Buffer.alloc(32, 4).toString('base64url');
const rawKeyCanary = 'sk-canary-raw-key-1234567890';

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

	it('exchanges a ticket for an active user and a canonical 256-bit session binding', async () => {
		const user = { id: 7, role: 100, status: 1, username: 'root' };
		const exchange = clientWith({
			issued_at: '2026-07-16T10:00:00Z',
			session_binding: sessionBinding,
			user
		}).client;
		await expect(exchange.exchangeSso(ticket, state)).resolves.toEqual({
			issuedAt: new Date('2026-07-16T10:00:00Z'),
			sessionBinding,
			user
		});
	});

	it.each([
		{ issued_at: '2026-07-16T10:00:00Z', user: { id: 7, role: 1, status: 1, username: 'user' } },
		{
			issued_at: '2026-07-16T10:00:00Z',
			session_binding: sessionBinding.slice(0, -1) + 'B',
			user: { id: 7, role: 1, status: 1, username: 'user' }
		},
		{
			issued_at: '2026-07-16T10:00:00Z',
			session_binding: sessionBinding,
			user: { id: 7, role: 1, status: 0, username: 'user' }
		}
	])('treats a schema-invalid or contradictory exchange 200 as unavailable', async (payload) => {
		await expect(clientWith(payload).client.exchangeSso(ticket, state)).rejects.toBeInstanceOf(
			NewApiUnavailableError
		);
	});

	it.each([
		`prefix_${rawKeyCanary}_suffix`,
		`prefix${rawKeyCanary}suffix`,
		'prefix Bearer credential-value',
		'prefix credential=credential-value'
	])('rejects a credential-shaped username before it can be displayed or persisted: %s', async (username) => {
		const payload = {
			issued_at: '2026-07-16T10:00:00Z',
			session_binding: sessionBinding,
			user: { id: 7, role: 1, status: 1, username }
		};

		const error = await clientWith(payload).client.exchangeSso(ticket, state).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(NewApiUnavailableError);
		expect(String(error)).not.toContain(rawKeyCanary);
	});

	it('sends the session binding on every user verification', async () => {
		const user = { id: 7, role: 100, status: 1, username: 'root' };
		const { client, postJson } = clientWith({ active: true, user });
		await expect(client.verifyUser(7, sessionBinding)).resolves.toEqual(user);
		expect(postJson).toHaveBeenCalledWith('/api/image-internal/v1/users/verify', {
			session_binding: sessionBinding,
			user_id: 7
		});
	});

	it('only treats an explicit inactive response as an identity rejection', async () => {
		await expect(clientWith({ active: false }).client.verifyUser(7, sessionBinding)).rejects.toBeInstanceOf(
			NewApiIdentityRejectedError
		);

		const user = { id: 7, role: 1, status: 1, username: 'user' };
		for (const payload of [
			{ user },
			{ active: true, user: { ...user, id: 8 } },
			{ active: true, user: { ...user, status: 0 } }
		]) {
			await expect(clientWith(payload).client.verifyUser(7, sessionBinding)).rejects.toBeInstanceOf(
				NewApiUnavailableError
			);
		}
	});

	it('rejects a credential-shaped username returned during verification', async () => {
		const payload = {
			active: true,
			user: { id: 7, role: 1, status: 1, username: `user_${rawKeyCanary}_suffix` }
		};

		await expect(clientWith(payload).client.verifyUser(7, sessionBinding)).rejects.toBeInstanceOf(
			NewApiUnavailableError
		);
	});

	it('treats malformed local binding data as unavailable without making a request', async () => {
		const { client, postJson } = clientWith({ active: false });
		await expect(client.verifyUser(7, 'x'.repeat(43))).rejects.toBeInstanceOf(NewApiUnavailableError);
		expect(postJson).not.toHaveBeenCalled();
	});

	it('maps identity rejection separately from temporary service failures', async () => {
		const rejected = vi.fn().mockRejectedValue(new HmacHttpError(403));
		const ambiguousUnauthorized = vi.fn().mockRejectedValue(new HmacHttpError(401));
		const unavailable = vi.fn().mockRejectedValue(new HmacHttpError(503));
		await expect(
			new NewApiWebClient({ postJson: rejected } as unknown as NewApiHmacClient).verifyUser(
				7,
				sessionBinding
			)
		).rejects.toBeInstanceOf(NewApiSessionBindingRejectedError);
		await expect(
			new NewApiWebClient({ postJson: ambiguousUnauthorized } as unknown as NewApiHmacClient).verifyUser(
				7,
				sessionBinding
			)
		).rejects.toBeInstanceOf(NewApiUnavailableError);
		await expect(
			new NewApiWebClient({ postJson: unavailable } as unknown as NewApiHmacClient).verifyUser(
				7,
				sessionBinding
			)
		).rejects.toBeInstanceOf(NewApiUnavailableError);
	});
});
