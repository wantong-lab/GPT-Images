import { describe, expect, it } from 'vitest';
import { handle } from '../../../src/hooks.server';

function eventWithRequestId(requestId?: string) {
	return {
		locals: {} as App.Locals,
		request: new Request('https://images.example.test/workspace', {
			headers: requestId ? { 'X-Request-Id': requestId } : undefined
		}),
		url: new URL('https://images.example.test/workspace')
	};
}

describe('server hooks', () => {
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
});
