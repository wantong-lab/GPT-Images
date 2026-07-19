import { createServer, type AddressInfo } from 'node:net';
import { Readable } from 'node:stream';

import { describe, expect, it, vi } from 'vitest';

import {
	ImageRelayError,
	NewApiImageClient,
	nodeRelayTransport,
	type GeneratedImageSource,
	type GenerateImageInput,
	type ImageRelayTransportRequest
} from '$lib/server/new-api/image-client';

const requestId = 'img_018f47a2-7b10-7f04-8e50-123456789abc';
const attemptId = '018f47a2-7b10-7f04-8e50-123456789abc';
const jobId = 'f47ac10b-58cc-4372-a567-0e02b2c3d479';
const internalResolver = async () => [{ address: '10.20.0.9', family: 4 as const }];
const publicResolver = async () => [{ address: '93.184.216.34', family: 4 as const }];

async function collectBody(body: ImageRelayTransportRequest['body']): Promise<Buffer> {
	if (body instanceof Uint8Array) return Buffer.from(body);
	const chunks: Buffer[] = [];
	for await (const chunk of body) chunks.push(Buffer.from(chunk));
	return Buffer.concat(chunks);
}

function jsonResponse(
	value: unknown,
	options: { request?: string; state?: string; status?: number } = {}
) {
	return {
		body: Readable.from([Buffer.from(JSON.stringify(value))]),
		headers: {
			'content-type': 'application/json',
			...(options.request === null
				? {}
				: { 'x-oneapi-request-id': options.request ?? requestId }),
			...(options.state ? { 'x-image-relay-state': options.state } : {})
		},
		status: options.status ?? 200
	};
}

function generationInput() {
	return {
		apiKey: 'sk-worker-secret-1234567890',
		attemptId,
		baseUrl: 'http://new-api:3000',
		jobId,
		mode: 'generation' as const,
		model: 'gpt-image-1',
		params: {
			background: 'transparent' as const,
			moderation: 'low' as const,
			output_format: 'png' as const,
			quality: 'high' as const,
			size: '1024x1024'
		},
		prompt: 'draw a precise test image',
		requestId,
		requestedOutputs: 1
	};
}

async function generateAndCollect(
	client: NewApiImageClient,
	input: GenerateImageInput = generationInput()
): Promise<{ outputCount: number; outputs: GeneratedImageSource[]; requestId: string }> {
	const outputs: GeneratedImageSource[] = [];
	const result = await client.generate(
		input,
		(source) => {
			outputs.push({ ...source });
		},
		async () => undefined
	);
	return { ...result, outputs };
}

describe('NewApiImageClient', () => {
	it('fails closed on Bun and joins a multipart writer before exposing an early response on Node', async () => {
		if (process.versions.bun) {
			const next = vi.fn(() => new Promise<IteratorResult<Uint8Array>>(() => undefined));
			await expect(
				nodeRelayTransport({
					body: { [Symbol.asyncIterator]: () => ({ next }) },
					headers: {},
					method: 'POST',
					path: '/v1/images/edits',
					signal: new AbortController().signal,
					target: {
						address: '127.0.0.1',
						family: 4,
						origin: 'http://127.0.0.1:1',
						port: 1,
						protocol: 'http:',
						requestHost: '127.0.0.1:1',
						serverName: '127.0.0.1'
					}
				})
			).rejects.toThrow();
			expect(next).not.toHaveBeenCalled();
			return;
		}

		const responseBody = '{"error":{}}';
		const server = createServer((socket) => {
			let received = Buffer.alloc(0);
			let responded = false;
			socket.on('data', (chunk) => {
				if (responded) return;
				received = Buffer.concat([received, chunk]);
				if (!received.includes(Buffer.from('\r\n\r\n'))) return;
				responded = true;
				socket.end(
					[
						'HTTP/1.1 503 Service Unavailable',
						'Content-Type: application/json',
						'X-Image-Relay-State: not_forwarded',
						`X-Oneapi-Request-Id: ${requestId}`,
						`Content-Length: ${Buffer.byteLength(responseBody)}`,
						'Connection: close',
						'',
						responseBody
					].join('\r\n')
				);
			});
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		const port = (server.address() as AddressInfo).port;
		let nextCalls = 0;
		let returned = false;
		const body: AsyncIterable<Uint8Array> = {
			[Symbol.asyncIterator]() {
				return {
					next: () => {
						nextCalls += 1;
						if (nextCalls === 1) {
							return Promise.resolve({ done: false as const, value: Buffer.alloc(1024) });
						}
						return new Promise<IteratorResult<Uint8Array>>(() => undefined);
					},
					return: () => {
						returned = true;
						return Promise.resolve({ done: true as const, value: undefined });
					}
				};
			}
		};

		try {
			const response = await nodeRelayTransport({
				body,
				headers: {
					'Content-Length': String(1024 * 1024),
					'Content-Type': 'multipart/form-data; boundary=test',
					Host: `127.0.0.1:${port}`
				},
				method: 'POST',
				path: '/v1/images/edits',
				signal: new AbortController().signal,
				target: {
					address: '127.0.0.1',
					family: 4,
					origin: `http://127.0.0.1:${port}`,
					port,
					protocol: 'http:',
					requestHost: `127.0.0.1:${port}`,
					serverName: '127.0.0.1'
				}
			});
				await collectBody(response.body);
			expect(response.status).toBe(503);
				expect(nextCalls).toBeGreaterThanOrEqual(1);
				expect(returned).toBe(true);
			} finally {
				await new Promise<void>((resolve, reject) =>
					server.close((error) => (error ? reject(error) : resolve()))
			);
		}
	});

	it('sends an exact pinned generations JSON request without internal fields', async () => {
		let captured: ImageRelayTransportRequest | undefined;
		const client = new NewApiImageClient({
			resolver: internalResolver,
			transport: vi.fn(async (request) => {
				captured = request;
				return jsonResponse({ data: [{ b64_json: Buffer.from('image').toString('base64') }] });
			})
		});

		const result = await generateAndCollect(client);
		expect(result).toMatchObject({ requestId, outputs: [{ kind: 'base64' }] });
		expect(captured).toMatchObject({
			headers: {
				Accept: 'application/json',
				Authorization: 'Bearer sk-worker-secret-1234567890',
				'Content-Type': 'application/json',
				Host: 'new-api:3000',
				'X-Image-Attempt-Id': attemptId,
				'X-Image-Job-Id': jobId,
				'X-Image-Request-Id': requestId
			},
			method: 'POST',
			path: '/v1/images/generations',
			target: { address: '10.20.0.9' }
		});
		expect(JSON.parse((await collectBody(captured!.body)).toString('utf8'))).toEqual({
			background: 'transparent',
			model: 'gpt-image-1',
			moderation: 'low',
			n: 1,
			output_format: 'png',
			prompt: 'draw a precise test image',
			quality: 'high',
			size: '1024x1024'
		});
	});

	it('forwards a 4K size independently from generation quality', async () => {
		let captured: ImageRelayTransportRequest | undefined;
		const client = new NewApiImageClient({
			resolver: internalResolver,
			transport: vi.fn(async (request) => {
				captured = request;
				return jsonResponse({ data: [{ b64_json: Buffer.from('image').toString('base64') }] });
			})
		});

		await generateAndCollect(client, {
			...generationInput(),
			model: 'gpt-image-2',
			params: { ...generationInput().params, quality: 'medium', size: '3824x2144' }
		});

		expect(JSON.parse((await collectBody(captured!.body)).toString('utf8'))).toMatchObject({
			model: 'gpt-image-2',
			quality: 'medium',
			size: '3824x2144'
		});
	});

	it('defaults omitted moderation to auto in the upstream request', async () => {
		let captured: ImageRelayTransportRequest | undefined;
		const client = new NewApiImageClient({
			resolver: internalResolver,
			transport: vi.fn(async (request) => {
				captured = request;
				return jsonResponse({ data: [{ b64_json: Buffer.from('image').toString('base64') }] });
			})
		});
		const input: GenerateImageInput = generationInput();
		const params = { ...input.params };
		delete params.moderation;

		await generateAndCollect(client, { ...input, params });

		expect(JSON.parse((await collectBody(captured!.body)).toString('utf8'))).toMatchObject({
			moderation: 'auto'
		});
	});

	it('streams ordered multi-reference edits with image[] and a PNG mask', async () => {
		let captured: ImageRelayTransportRequest | undefined;
		const client = new NewApiImageClient({
			resolver: internalResolver,
			transport: vi.fn(async (request) => {
				captured = request;
				return jsonResponse({ data: [{ url: 'https://cdn.example/result.png?sig=one' }] });
			})
		});
		const first = Buffer.from('first-reference');
		const second = Buffer.from('second-reference');
		const mask = Buffer.from('png-mask');
		const editParams: GenerateImageInput['params'] = {
			...generationInput().params,
			input_fidelity: 'high'
		};
		delete editParams.moderation;

		await generateAndCollect(client, {
			...generationInput(),
			inputs: [
				{
					kind: 'reference',
					mimeType: 'image/jpeg',
					open: async () => Readable.from([first]),
					position: 0,
					sizeBytes: first.byteLength
				},
				{
					kind: 'reference',
					mimeType: 'image/webp',
					open: async () => Readable.from([second]),
					position: 1,
					sizeBytes: second.byteLength
				},
				{
					kind: 'mask',
					mimeType: 'image/png',
					open: async () => Readable.from([mask]),
					position: 0,
					sizeBytes: mask.byteLength
				}
			],
			mode: 'edit',
			params: editParams
		});

		expect(captured?.path).toBe('/v1/images/edits');
		expect(captured?.headers['Content-Type']).toMatch(/^multipart\/form-data; boundary=/);
		const body = (await collectBody(captured!.body)).toString('latin1');
		expect(body.match(/name="image\[\]"/g)).toHaveLength(2);
		expect(body.match(/name="mask"/g)).toHaveLength(1);
		expect(body.indexOf('first-reference')).toBeLessThan(body.indexOf('second-reference'));
			expect(body).toContain('name="input_fidelity"\r\n\r\nhigh');
			expect(body).toContain('name="moderation"\r\n\r\nauto');
			expect(body).toContain('name="quality"\r\n\r\nhigh');
			expect(body).toContain('name="size"\r\n\r\n1024x1024');
		expect(Number(captured?.headers['Content-Length'])).toBe(Buffer.byteLength(body, 'latin1'));
	});

	it.each([429, 502, 503])(
		'classifies only a trusted not_forwarded %i as safely retryable',
		async (status) => {
			const safe = new NewApiImageClient({
				resolver: internalResolver,
				transport: async () =>
					jsonResponse({ error: {} }, { state: 'not_forwarded', status })
			});
			await expect(generateAndCollect(safe)).rejects.toMatchObject({
				kind: 'not_forwarded',
				requestId,
				status
			});

			const unsafe = new NewApiImageClient({
				resolver: internalResolver,
				transport: async () => jsonResponse({ error: {} }, { status })
			});
			await expect(generateAndCollect(unsafe)).rejects.toMatchObject({
				kind: 'uncertain',
				status
			});
		}
	);

	it('classifies an upstream 408 as uncertain even when it has no relay marker', async () => {
		const client = new NewApiImageClient({
			resolver: internalResolver,
			transport: async () => jsonResponse({ error: {} }, { status: 408 })
		});

		await expect(generateAndCollect(client)).rejects.toMatchObject({
			kind: 'uncertain',
			status: 408
		});
	});

	it('applies the relay deadline while DNS resolution is still pending', async () => {
		const client = new NewApiImageClient({
			relayTimeoutMs: 5,
			resolver: () => new Promise(() => undefined),
			transport: vi.fn()
		});

		await expect(generateAndCollect(client)).rejects.toMatchObject({
			code: 'NEW_API_UNREACHABLE',
			kind: 'not_forwarded'
		});
	});

	it('runs the dispatch fence after request preparation and before opening the transport', async () => {
		const order: string[] = [];
		const failure = new Error('dispatch commit unknown');
		const transport = vi.fn();
		const client = new NewApiImageClient({
			resolver: async () => {
				order.push('dns');
				return internalResolver();
			},
			transport
		});

		await expect(
			client.generate(
				generationInput(),
				async () => undefined,
				async () => {
					order.push('dispatch-fence');
					throw failure;
				}
			)
		).rejects.toBe(failure);
		expect(order).toEqual(['dns', 'dispatch-fence']);
		expect(transport).not.toHaveBeenCalled();
	});

	it('uses the same relay deadline for a stalled response body and destroys it', async () => {
		const body = new Readable({ read() {} });
		const client = new NewApiImageClient({
			relayTimeoutMs: 5,
			resolver: internalResolver,
			transport: async () => ({
				body,
				headers: { 'content-type': 'application/json', 'x-oneapi-request-id': requestId },
				status: 200
			})
		});

		await expect(generateAndCollect(client)).rejects.toMatchObject({
			code: 'NEW_API_RESPONSE_INCOMPLETE',
			kind: 'uncertain'
		});
		expect(body.destroyed).toBe(true);
	});

	it('rejects missing or mismatched New API request IDs without retrying', async () => {
		for (const responseRequestId of [null, 'another-request-id']) {
			const client = new NewApiImageClient({
				resolver: internalResolver,
				transport: async () =>
					jsonResponse(
						{ data: [{ b64_json: Buffer.from('image').toString('base64') }] },
						{ request: responseRequestId as never }
					)
			});
			await expect(generateAndCollect(client)).rejects.toMatchObject({
				kind: 'uncertain'
			});
		}
	});

	it('destroys an untrusted response body before rejecting its request ID', async () => {
		const body = Readable.from([Buffer.from('{"data":[]}')]);
		const client = new NewApiImageClient({
			resolver: internalResolver,
			transport: async () => ({
				body,
				headers: { 'content-type': 'application/json', 'x-oneapi-request-id': 'wrong' },
				status: 200
			})
		});

		await expect(generateAndCollect(client)).rejects.toMatchObject({
			code: 'NEW_API_REQUEST_ID_MISMATCH',
			kind: 'uncertain'
		});
		expect(body.destroyed).toBe(true);
	});

	it('streams response items through one backpressured consumer and returns only a count', async () => {
		const positions: number[] = [];
		let active = 0;
		let maximumActive = 0;
		const client = new NewApiImageClient({
			resolver: internalResolver,
			transport: async () =>
				jsonResponse({
					data: [
						{ b64_json: Buffer.from('first').toString('base64') },
						{ b64_json: Buffer.from('second').toString('base64') }
					]
				})
		});

		const result = await client.generate(
			{ ...generationInput(), requestedOutputs: 2 },
			async (_source, position) => {
				active += 1;
				maximumActive = Math.max(maximumActive, active);
				positions.push(position);
				await Promise.resolve();
				active -= 1;
			},
			async () => undefined
		);

		expect(result).toEqual({ outputCount: 2, requestId });
		expect(positions).toEqual([0, 1]);
		expect(maximumActive).toBe(1);
		expect(result).not.toHaveProperty('outputs');
	});

	it('propagates a local output consumer failure without reclassifying it as upstream failure', async () => {
		const failure = new Error('local storage failed');
		const client = new NewApiImageClient({
			resolver: internalResolver,
			transport: async () =>
				jsonResponse({ data: [{ b64_json: Buffer.from('image').toString('base64') }] })
		});

		await expect(
			client.generate(
				generationInput(),
				() => Promise.reject(failure),
				async () => undefined
			)
		).rejects.toBe(failure);
	});

	it('rejects oversized declared JSON before reading and destroys the body', async () => {
		const body = Readable.from([Buffer.from('{"data":[]}')]);
		const client = new NewApiImageClient({
			resolver: internalResolver,
			transport: async () => ({
				body,
				headers: {
					'content-length': String(1024 * 1024 * 1024),
					'content-type': 'application/json',
					'x-oneapi-request-id': requestId
				},
				status: 200
			})
		});

		await expect(generateAndCollect(client)).rejects.toMatchObject({
			code: 'INVALID_IMAGE_RESPONSE',
			kind: 'failed'
		});
		expect(body.destroyed).toBe(true);
	});

	it('enforces the shared 160 MiB aggregate relay envelope for multi-output jobs', async () => {
		const body = Readable.from([Buffer.from('{"data":[]}')]);
		const client = new NewApiImageClient({
			resolver: internalResolver,
			transport: async () => ({
				body,
				headers: {
					'content-length': String(160 * 1024 * 1024 + 1),
					'content-type': 'application/json',
					'x-oneapi-request-id': requestId
				},
				status: 200
			})
		});

		await expect(
			generateAndCollect(client, { ...generationInput(), requestedOutputs: 10 })
		).rejects.toMatchObject({
			code: 'INVALID_IMAGE_RESPONSE',
			kind: 'failed'
		});
		expect(body.destroyed).toBe(true);
	});

	it('treats a truncated declared JSON response as uncertain', async () => {
		const payload = Buffer.from(
			JSON.stringify({ data: [{ b64_json: Buffer.from('image').toString('base64') }] })
		);
		const client = new NewApiImageClient({
			resolver: internalResolver,
			transport: async () => ({
				body: Readable.from([payload]),
				headers: {
					'content-length': String(payload.byteLength + 1),
					'content-type': 'application/json',
					'x-oneapi-request-id': requestId
				},
				status: 200
			})
		});

		await expect(generateAndCollect(client)).rejects.toMatchObject({
			code: 'NEW_API_RESPONSE_INCOMPLETE',
			kind: 'uncertain'
		});
	});

	it('treats a clean EOF in undeclared truncated JSON as uncertain', async () => {
		const client = new NewApiImageClient({
			resolver: internalResolver,
			transport: async () => ({
				body: Readable.from([Buffer.from('{"data":[{"b64_json":"aW1hZ2U="}')]),
				headers: {
					'content-type': 'application/json',
					'x-oneapi-request-id': requestId
				},
				status: 200
			})
		});

		await expect(generateAndCollect(client)).rejects.toMatchObject({
			code: 'NEW_API_RESPONSE_INCOMPLETE',
			kind: 'uncertain'
		});
	});

	it('validates result count, source exclusivity and canonical base64', async () => {
		for (const response of [
			{ data: [] },
			{ data: [{ b64_json: '%%%not-base64' }] },
			{ data: [{ revised_prompt: 'missing image source' }] }
		]) {
			const client = new NewApiImageClient({
				resolver: internalResolver,
				transport: async () => jsonResponse(response)
			});
			await expect(generateAndCollect(client)).rejects.toMatchObject({
				kind: 'failed'
			});
		}
	});

	it('prefers base64 when New API includes both base64 and a convenience URL', async () => {
		const outputs: GeneratedImageSource[] = [];
		const client = new NewApiImageClient({
			resolver: internalResolver,
			transport: async () =>
				jsonResponse({
					data: [
						{
							b64_json: Buffer.from('image').toString('base64'),
							url: 'https://cdn.example/result.png'
						}
					]
				})
		});

		await expect(
			client.generate(
				generationInput(),
				async (source) => {
					outputs.push({ ...source });
				},
				async () => undefined
			)
		).resolves.toMatchObject({ outputCount: 1, requestId });
		expect(outputs).toEqual([{ base64: Buffer.from('image').toString('base64'), kind: 'base64' }]);
	});

	it('downloads a pinned public URL without Authorization and rejects redirects', async () => {
		let capturedHeaders: Readonly<Record<string, string>> | undefined;
		const client = new NewApiImageClient({
			downloadResolver: publicResolver,
			downloadTransport: vi.fn(async (request) => {
				capturedHeaders = request.headers;
				return {
					body: Readable.from([Buffer.from('downloaded-image')]),
					headers: {
						'content-length': String(Buffer.byteLength('downloaded-image')),
						'content-type': 'image/png'
					},
					status: 200
				};
			}),
			resolver: internalResolver,
			transport: async () =>
				jsonResponse({ data: [{ url: 'https://cdn.example/result.png?sig=one' }] })
		});
		const generated = await generateAndCollect(client);
		await expect(client.materialize(generated.outputs[0]!)).resolves.toEqual(
			Buffer.from('downloaded-image')
		);
		expect(capturedHeaders).not.toHaveProperty('Authorization');

		const redirectBody = Readable.from([]);
		const redirecting = new NewApiImageClient({
			downloadResolver: publicResolver,
			downloadTransport: async () => ({
				body: redirectBody,
				headers: { location: 'https://other.example/image.png' },
				status: 302
			}),
			resolver: internalResolver,
			transport: async () => jsonResponse({ data: [] })
		});
		await expect(
			redirecting.materialize({ kind: 'url', url: 'https://cdn.example/result.png' })
		).rejects.toBeInstanceOf(ImageRelayError);
		expect(redirectBody.destroyed).toBe(true);
	});

	it('destroys downloads rejected by type, encoding, or declared size checks', async () => {
		const rejectedHeaders: Array<Record<string, string>> = [
			{ 'content-type': 'text/html' },
			{ 'content-encoding': 'gzip', 'content-type': 'image/png' },
			{ 'content-length': String(100 * 1024 * 1024 + 1), 'content-type': 'image/png' }
		];
		for (const headers of rejectedHeaders) {
			const body = Readable.from([Buffer.from('untrusted-download')]);
			const client = new NewApiImageClient({
				downloadResolver: publicResolver,
				downloadTransport: async () => ({ body, headers, status: 200 }),
				resolver: internalResolver,
				transport: vi.fn()
			});

			await expect(
				client.materialize({ kind: 'url', url: 'https://cdn.example/result.png' })
			).rejects.toBeInstanceOf(ImageRelayError);
			expect(body.destroyed).toBe(true);
		}
	});
});
