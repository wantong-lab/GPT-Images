import { describe, expect, it, vi } from 'vitest';
import { createHandle, createServerInit, handle } from '../../../src/hooks.server';

function cookies(value?: string) {
	return {
		delete: vi.fn(),
		get: vi.fn().mockReturnValue(value),
		getAll: vi.fn(),
		serialize: vi.fn(),
		set: vi.fn()
	};
}

function eventWithRequestId(requestId?: string) {
	return {
		cookies: cookies(),
		locals: {} as App.Locals,
		request: new Request('https://images.example.test/workspace', {
			headers: requestId ? { 'X-Request-Id': requestId } : undefined
		}),
		url: new URL('https://images.example.test/workspace')
	};
}

describe('server hooks', () => {
	it('waits for integration credential rotation before server initialization completes', async () => {
		const startup = vi.fn().mockResolvedValue('issued');
		await createServerInit(startup)();
		expect(startup).toHaveBeenCalledTimes(1);
	});

	it('propagates a valid request id and applies security headers', async () => {
		const event = eventWithRequestId('req_valid-1');
		const response = await handle({
			event,
			resolve: async () => new Response('ok')
		} as never);

		expect(event.locals.requestId).toBe('req_valid-1');
		expect(response.headers.get('X-Request-Id')).toBe('req_valid-1');
		expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
		expect(response.headers.get('X-Frame-Options')).toBe('DENY');
	});

	it('replaces an invalid request id', async () => {
		const event = eventWithRequestId('invalid request id');
		const response = await handle({
			event,
			resolve: async () => new Response('ok')
		} as never);

		expect(event.locals.requestId).not.toBe('invalid request id');
		expect(response.headers.get('X-Request-Id')).toBe(event.locals.requestId);
	});

	it.each([
		'req_sk-canary-raw-key-1234567890_suffix',
		'reqsk-canary-raw-key-1234567890suffix',
		'req_Bearer_credential-value',
		'req_credential:value'
	])('replaces a credential-shaped request id without reflecting it: %s', async (requestId) => {
		const event = eventWithRequestId(requestId);
		const response = await handle({
			event,
			resolve: async () => new Response('ok')
		} as never);

		expect(event.locals.requestId).not.toBe(requestId);
		expect(response.headers.get('X-Request-Id')).toBe(event.locals.requestId);
		expect(JSON.stringify({ locals: event.locals, headers: [...response.headers] })).not.toContain(requestId);
	});

	it('does not swallow framework control-flow exceptions', async () => {
		const event = eventWithRequestId();
		const controlFlow = new Error('framework control flow');

		await expect(
			handle({
				event,
				resolve: async () => {
					throw controlFlow;
				}
			} as never)
		).rejects.toBe(controlFlow);
	});

	it('does not load sessions for any health probe', async () => {
		const authLoader = vi.fn();
		const healthHandle = createHandle(authLoader);
		const event = {
			...eventWithRequestId(),
			url: new URL('https://images.example.test/health/live')
		};
		await healthHandle({ event, resolve: async () => new Response('ok') } as never);
		expect(authLoader).not.toHaveBeenCalled();
		expect(event.locals.auth).toEqual({ clearCookie: false, kind: 'anonymous' });
	});

	it('refreshes an authenticated session cookie without exposing it to locals', async () => {
		const sessionToken = 'a'.repeat(43);
		const cookieJar = cookies(sessionToken);
		const authLoader = vi.fn().mockResolvedValue({
			csrfToken: 'c'.repeat(43),
			kind: 'authenticated',
			refreshCookie: true,
			sessionExpiresAt: new Date('2026-07-16T18:00:00Z'),
			sessionId: crypto.randomUUID(),
			storage: { quotaBytes: 1, reservedBytes: 0, resultBytes: 0, temporaryBytes: 0, unlimited: false },
			user: { id: crypto.randomUUID(), newApiUserId: 1, role: 1, username: 'user' }
		});
		const authHandle = createHandle(authLoader);
		const event = { ...eventWithRequestId(), cookies: cookieJar };
		await authHandle({ event, resolve: async () => new Response('ok') } as never);

		expect(authLoader).toHaveBeenCalledWith(sessionToken);
		expect(cookieJar.set).toHaveBeenCalledWith(
			'__Host-gpt_images_session',
			sessionToken,
			expect.objectContaining({ httpOnly: true, path: '/', secure: true })
		);
		expect(JSON.stringify(event.locals)).not.toContain(sessionToken);
	});
});
