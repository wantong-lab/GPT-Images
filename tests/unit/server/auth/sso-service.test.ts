import { describe, expect, it, vi } from 'vitest';

import type { SessionService } from '$lib/server/auth/session-service';
import { SsoInputError, SsoService } from '$lib/server/auth/sso-service';
import type { NewApiWebClient } from '$lib/server/new-api/web-client';

const request = 'r'.repeat(43);
const state = Buffer.alloc(32, 2).toString('base64url');
const ticket = 't'.repeat(43);
const sessionBinding = Buffer.alloc(32, 4).toString('base64url');

describe('SSO service', () => {
	it('prepares a two-stage login using a server-generated state', async () => {
		const newApi = {
			prepareSso: vi.fn().mockResolvedValue('https://api.example.test/api/image-sso/authorize')
		};
		const service = new SsoService(
			newApi as unknown as NewApiWebClient,
			{} as SessionService,
			() => state
		);
		await expect(service.start(request)).resolves.toEqual({
			authorizeUrl: 'https://api.example.test/api/image-sso/authorize',
			state
		});
		expect(newApi.prepareSso).toHaveBeenCalledWith(request, state);
	});

	it('rejects missing, malformed or mismatched state before ticket exchange', async () => {
		const newApi = { exchangeSso: vi.fn() };
		const sessions = { create: vi.fn() };
		const service = new SsoService(newApi as unknown as NewApiWebClient, sessions as unknown as SessionService);
		for (const stateCookie of [undefined, Buffer.alloc(32, 3).toString('base64url'), 'malformed']) {
			await expect(service.callback(ticket, state, stateCookie)).rejects.toBeInstanceOf(SsoInputError);
		}
		expect(newApi.exchangeSso).not.toHaveBeenCalled();
	});

	it('exchanges a bound ticket and creates an independent Svelte session', async () => {
		const identity = {
			issuedAt: new Date('2026-07-16T10:00:00Z'),
			sessionBinding,
			user: { id: 7, role: 1 as const, status: 1, username: 'user' }
		};
		const created = { auth: { kind: 'authenticated' }, token: 'local-session' };
		const newApi = { exchangeSso: vi.fn().mockResolvedValue(identity) };
		const sessions = { create: vi.fn().mockResolvedValue(created) };
		const service = new SsoService(newApi as unknown as NewApiWebClient, sessions as unknown as SessionService);
		await expect(service.callback(ticket, state, state)).resolves.toBe(created);
		expect(newApi.exchangeSso).toHaveBeenCalledWith(ticket, state);
		expect(sessions.create).toHaveBeenCalledWith(identity);
	});
});
