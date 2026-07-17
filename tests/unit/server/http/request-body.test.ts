import { describe, expect, it } from 'vitest';

import { readLimitedJsonBody, requireEmptyRequestBody } from '$lib/server/http/request-body';

function streamedRequest(
	chunks: readonly string[],
	options: { contentLength?: string; onCancel?: () => void } = {}
): Request {
	const encoder = new TextEncoder();
	const body = new ReadableStream<Uint8Array>({
		cancel() {
			options.onCancel?.();
		},
		start(controller) {
			for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
			if (!options.onCancel) controller.close();
		}
	});
	const headers = new Headers({ 'Content-Type': 'application/json' });
	if (options.contentLength !== undefined) headers.set('Content-Length', options.contentLength);
	return new Request('https://images.example.test/body', {
		body,
		duplex: 'half',
		headers,
		method: 'POST'
	} as RequestInit & { duplex: 'half' });
}

describe('bounded request body readers', () => {
	it('parses split chunked JSON within the explicit byte limit', async () => {
		await expect(readLimitedJsonBody(streamedRequest(['{"ok":', 'true}']), 32)).resolves.toEqual({
			ok: true
		});
	});

	it('cancels an oversized chunked stream as soon as the limit is exceeded', async () => {
		let cancelled = false;
		await expect(
			readLimitedJsonBody(
				streamedRequest(['1234', '5'], {
					onCancel: () => {
						cancelled = true;
					}
				}),
				4
			)
		).rejects.toMatchObject({ code: 'INVALID_REQUEST', status: 400 });
		expect(cancelled).toBe(true);
	});

	it('rejects a body whose actual bytes exceed a forged smaller Content-Length', async () => {
		await expect(
			readLimitedJsonBody(streamedRequest(['{}x'], { contentLength: '2' }), 16)
		).rejects.toMatchObject({ code: 'INVALID_REQUEST', status: 400 });
	});

	it('rejects and cancels a non-empty body on bodyless mutations', async () => {
		let cancelled = false;
		await expect(
			requireEmptyRequestBody(
				streamedRequest(['x'], {
					onCancel: () => {
						cancelled = true;
					}
				})
			)
		).rejects.toMatchObject({ code: 'INVALID_REQUEST', status: 400 });
		expect(cancelled).toBe(true);
	});
});
