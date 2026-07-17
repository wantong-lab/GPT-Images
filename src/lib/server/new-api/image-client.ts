import { randomBytes } from 'node:crypto';
import * as http from 'node:http';
import * as https from 'node:https';
import { isIP } from 'node:net';
import type { ClientRequest, IncomingHttpHeaders } from 'node:http';

import { JSONParser } from '@streamparser/json';
import * as z from 'zod';

import {
	resolvePinnedInternalTarget,
	resolvePinnedPublicUrl,
	type DnsResolver,
	type PinnedTarget
} from '../security/urls';
import { MAX_OUTPUT_IMAGE_BYTES } from '../storage/image-validation';
import { IMAGE_RELAY_REQUEST_ID_PATTERN } from './worker-client';

const IMAGE_RELAY_STATE_HEADER = 'x-image-relay-state';
const NEW_API_REQUEST_ID_HEADER = 'x-oneapi-request-id';
const DEFAULT_RELAY_TIMEOUT_MS = 30 * 60 * 1_000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 60_000;
const MAX_ERROR_RESPONSE_BYTES = 1024 * 1024;
const MAX_OUTPUTS = 10;
const MAX_RELAY_RESPONSE_BYTES = 160 * 1024 * 1024;
const MAX_BASE64_RESPONSE_CHARS = Math.ceil((MAX_OUTPUT_IMAGE_BYTES * 4) / 3) + 4;
const MAX_RESPONSE_ITEM_OVERHEAD_BYTES = 4096;
const MAX_RESPONSE_OVERHEAD_BYTES = 1024 * 1024;
const RESPONSE_PARSE_CHUNK_BYTES = 64 * 1024;
const SAFE_NOT_FORWARDED_STATUS = new Set([429, 502, 503]);
const ALLOWED_IMAGE_CONTENT_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const API_KEY_PATTERN = /^sk-[A-Za-z0-9_-]{8,508}$/;

type BinaryBody = Uint8Array | AsyncIterable<Uint8Array>;

export interface ImageRelayTransportRequest {
	body: BinaryBody;
	headers: Readonly<Record<string, string>>;
	method: 'POST';
	path: '/v1/images/edits' | '/v1/images/generations';
	signal: AbortSignal;
	target: PinnedTarget;
}

export interface ImageDownloadTransportRequest {
	headers: Readonly<Record<string, string>>;
	method: 'GET';
	path: string;
	signal: AbortSignal;
	target: PinnedTarget;
}

export interface ImageHttpResponse {
	body: AsyncIterable<Uint8Array>;
	headers: Readonly<Record<string, string>>;
	status: number;
}

export type ImageRelayTransport = (
	request: ImageRelayTransportRequest
) => Promise<ImageHttpResponse>;
export type ImageDownloadTransport = (
	request: ImageDownloadTransportRequest
) => Promise<ImageHttpResponse>;

export interface ImageRelayInputFile {
	kind: 'mask' | 'reference';
	mimeType: 'image/jpeg' | 'image/png' | 'image/webp';
	open: () => Promise<AsyncIterable<Uint8Array>>;
	position: number;
	sizeBytes: number;
}

export interface ImageRelayParameters {
	background?: 'auto' | 'opaque' | 'transparent';
	input_fidelity?: 'high' | 'low';
	moderation?: 'auto' | 'low';
	output_compression?: number;
	output_format?: 'jpeg' | 'png' | 'webp';
	quality?: 'auto' | 'hd' | 'high' | 'low' | 'medium' | 'standard';
	size?: string;
}

export interface GenerateImageInput {
	apiKey: string;
	attemptId: string;
	baseUrl: string;
	inputs?: readonly ImageRelayInputFile[];
	jobId: string;
	mode: 'edit' | 'generation';
	model: string;
	params: ImageRelayParameters;
	prompt: string;
	requestId: string;
	requestedOutputs: number;
	signal?: AbortSignal;
}

export type GeneratedImageSource =
	| Readonly<{ base64: string; kind: 'base64' }>
	| Readonly<{ kind: 'url'; url: string }>;

export interface GenerateImageResult {
	outputCount: number;
	requestId: string;
}

export type GeneratedImageConsumer = (
	source: GeneratedImageSource,
	position: number
) => void | Promise<void>;

export type BeforeImageRelayDispatch = () => void | Promise<void>;

export type ImageRelayFailureKind = 'failed' | 'not_forwarded' | 'uncertain';

export class ImageRelayError extends Error {
	readonly code: string;
	readonly kind: ImageRelayFailureKind;
	readonly requestId: string;
	readonly status: number | undefined;

	constructor(options: {
		code: string;
		kind: ImageRelayFailureKind;
		requestId: string;
		status?: number;
	}) {
		super('New API image request failed');
		this.name = 'ImageRelayError';
		this.code = options.code;
		this.kind = options.kind;
		this.requestId = options.requestId;
		this.status = options.status;
	}
}

class ImageTransportError extends Error {
	constructor(readonly connected: boolean) {
		super('Image transport failed');
		this.name = 'ImageTransportError';
	}
}

class ImageUploadStoppedError extends Error {}

const sizeSchema = z.string().refine((value) => {
	if (value === 'auto') return true;
	const match = /^(\d{2,4})x(\d{2,4})$/.exec(value);
	if (!match) return false;
	const width = Number(match[1]);
	const height = Number(match[2]);
	return width <= 8192 && height <= 8192 && width * height <= 25_000_000;
});

const paramsSchema = z.strictObject({
	background: z.enum(['auto', 'opaque', 'transparent']).optional(),
	input_fidelity: z.enum(['high', 'low']).optional(),
	moderation: z.enum(['auto', 'low']).optional(),
	output_compression: z.number().int().min(0).max(100).optional(),
	output_format: z.enum(['jpeg', 'png', 'webp']).optional(),
	quality: z.enum(['auto', 'hd', 'high', 'low', 'medium', 'standard']).optional(),
	size: sizeSchema.optional()
});

const responseItemSchema = z
	.strictObject({
		b64_json: z.string().max(MAX_BASE64_RESPONSE_CHARS).optional(),
		revised_prompt: z.string().max(32_000).optional(),
		url: z.string().max(8192).optional()
	})
	.refine((item) => (item.b64_json === undefined) !== (item.url === undefined));

function normalizedHeaders(headers: IncomingHttpHeaders): Record<string, string> {
	const result: Record<string, string> = {};
	for (const [name, value] of Object.entries(headers)) {
		if (typeof value === 'string') result[name.toLowerCase()] = value;
		else if (Array.isArray(value) && value[0] !== undefined) result[name.toLowerCase()] = value[0];
	}
	return result;
}

function waitForDrain(
	request: ClientRequest,
	signal: AbortSignal,
	stopSignal: AbortSignal
): Promise<void> {
	if (stopSignal.aborted) return Promise.reject(new ImageUploadStoppedError());
	if (signal.aborted || request.destroyed) return Promise.reject(new ImageTransportError(true));
	return new Promise<void>((resolve, reject) => {
		const cleanup = (): void => {
			request.removeListener('drain', drained);
			request.removeListener('error', failed);
			request.removeListener('close', closed);
			signal.removeEventListener('abort', aborted);
			stopSignal.removeEventListener('abort', stopped);
		};
		const drained = (): void => {
			cleanup();
			resolve();
		};
		const failed = (): void => {
			cleanup();
			reject(new ImageTransportError(true));
		};
		const closed = (): void => {
			cleanup();
			reject(new ImageTransportError(true));
		};
		const aborted = (): void => {
			cleanup();
			reject(new ImageTransportError(true));
		};
		const stopped = (): void => {
			cleanup();
			reject(new ImageUploadStoppedError());
		};
		request.once('drain', drained);
		request.once('error', failed);
		request.once('close', closed);
		signal.addEventListener('abort', aborted, { once: true });
		stopSignal.addEventListener('abort', stopped, { once: true });
	});
}

function nextBodyChunk(
	iterator: AsyncIterator<Uint8Array>,
	signal: AbortSignal,
	stopSignal: AbortSignal
): Promise<IteratorResult<Uint8Array> | undefined> {
	if (stopSignal.aborted) return Promise.resolve(undefined);
	if (signal.aborted) return Promise.reject(new ImageTransportError(true));
	const next = Promise.resolve(iterator.next());
	return new Promise((resolve, reject) => {
		let settled = false;
		const cleanup = (): void => {
			signal.removeEventListener('abort', aborted);
			stopSignal.removeEventListener('abort', stopped);
		};
		const aborted = (): void => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(new ImageTransportError(true));
		};
		const stopped = (): void => {
			if (settled) return;
			settled = true;
			cleanup();
			const returned = iterator.return?.();
			if (returned) void Promise.resolve(returned).catch(() => undefined);
			resolve(undefined);
		};
		signal.addEventListener('abort', aborted, { once: true });
		stopSignal.addEventListener('abort', stopped, { once: true });
		next.then(
			(result) => {
				if (settled) return;
				settled = true;
				cleanup();
				resolve(result);
			},
			() => {
				if (settled) return;
				settled = true;
				cleanup();
				reject(new ImageTransportError(true));
			}
		);
	});
}

function writeBody(
	request: ClientRequest,
	body: BinaryBody,
	signal: AbortSignal,
	stopSignal: AbortSignal
): Promise<void> {
	if (signal.aborted) return Promise.reject(new ImageTransportError(true));
	if (body instanceof Uint8Array) {
		request.end(body);
		return Promise.resolve();
	}
	return (async () => {
		const iterator = body[Symbol.asyncIterator]();
		try {
			for (;;) {
				const result = await nextBodyChunk(iterator, signal, stopSignal);
				if (!result || result.done) break;
				const chunk = result.value;
				if (signal.aborted) throw new ImageTransportError(true);
				if (!(chunk instanceof Uint8Array)) throw new ImageTransportError(true);
				if (!request.write(chunk)) await waitForDrain(request, signal, stopSignal);
			}
			if (!stopSignal.aborted) request.end();
		} catch (error) {
			const returned = iterator.return?.();
			if (returned) void Promise.resolve(returned).catch(() => undefined);
			throw error;
		}
	})().catch((error: unknown) => {
		if (stopSignal.aborted || error instanceof ImageUploadStoppedError) return;
		request.destroy(error instanceof Error ? error : undefined);
		throw error;
	});
}

/** @internal Exported for the early-response upload lifecycle regression test. */
export function nodeRelayTransport(request: ImageRelayTransportRequest): Promise<ImageHttpResponse> {
	// Bun 1.3.x's node:http compatibility layer withholds an early response until
	// the streaming request body ends. The production image worker is Node-only
	// so an accidental Bun launch must fail before opening a relay connection.
	if (process.versions.bun) return Promise.reject(new ImageTransportError(false));
	return new Promise((resolve, reject) => {
		const requestFunction = request.target.protocol === 'https:' ? https.request : http.request;
		const stopUpload = new AbortController();
		let connected = false;
		let responseReceived = false;
		let settled = false;
		let writer = Promise.resolve();
		const finish = (callback: () => void): void => {
			if (settled) return;
			settled = true;
			callback();
		};
		const outgoing = requestFunction(
			{
				agent: false,
				family: request.target.family,
				headers: request.headers,
				host: request.target.address,
				maxHeaderSize: 32 * 1024,
				method: request.method,
				path: request.path,
				port: request.target.port,
				servername:
					request.target.protocol === 'https:' && isIP(request.target.serverName) === 0
						? request.target.serverName
						: undefined,
				signal: request.signal
			},
			(response) => {
				if (settled) {
					response.destroy();
					return;
				}
				connected = true;
				responseReceived = true;
				stopUpload.abort();
				if (!outgoing.writableEnded) outgoing.end();
				void writer.then(
					() =>
						finish(() =>
							resolve({
								body: response,
								headers: normalizedHeaders(response.headers),
								status: response.statusCode ?? 502
							})
						),
					() => finish(() => reject(new ImageTransportError(connected)))
				);
			}
		);
		outgoing.once('socket', (socket) => {
			const event = request.target.protocol === 'https:' ? 'secureConnect' : 'connect';
			if (!socket.connecting && request.target.protocol === 'http:') connected = true;
			else socket.once(event, () => (connected = true));
		});
		outgoing.once('error', () => {
			if (!responseReceived) {
				stopUpload.abort();
				finish(() => reject(new ImageTransportError(connected)));
			}
		});
		outgoing.flushHeaders();
		writer = writeBody(outgoing, request.body, request.signal, stopUpload.signal);
		void writer.catch(() =>
			finish(() => reject(new ImageTransportError(connected)))
		);
	});
}

function nodeDownloadTransport(request: ImageDownloadTransportRequest): Promise<ImageHttpResponse> {
	return new Promise((resolve, reject) => {
		const outgoing = https.request(
			{
				agent: false,
				family: request.target.family,
				headers: request.headers,
				host: request.target.address,
				maxHeaderSize: 32 * 1024,
				method: 'GET',
				path: request.path,
				port: request.target.port,
				servername: isIP(request.target.serverName) === 0 ? request.target.serverName : undefined,
				signal: request.signal
			},
			(response) =>
				resolve({
					body: response,
					headers: normalizedHeaders(response.headers),
					status: response.statusCode ?? 502
				})
		);
		outgoing.once('error', () => reject(new ImageTransportError(true)));
		outgoing.end();
	});
}

function validRelayInput(input: GenerateImageInput): void {
	const parsedParams = input ? paramsSchema.safeParse(input.params) : undefined;
	if (
		!input ||
		(input.mode !== 'generation' && input.mode !== 'edit') ||
		!API_KEY_PATTERN.test(input.apiKey) ||
		!/^[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
			input.attemptId
		) ||
		!/^[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
			input.jobId
		) ||
		!IMAGE_RELAY_REQUEST_ID_PATTERN.test(input.requestId) ||
		typeof input.model !== 'string' ||
		!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,254}$/.test(input.model) ||
		typeof input.prompt !== 'string' ||
		input.prompt.length < 1 ||
		input.prompt.length > 32_000 ||
		!Number.isSafeInteger(input.requestedOutputs) ||
		input.requestedOutputs < 1 ||
		input.requestedOutputs > MAX_OUTPUTS ||
		!parsedParams?.success ||
		(input.mode === 'generation' && parsedParams.data.input_fidelity !== undefined) ||
		(parsedParams.data.background === 'transparent' && parsedParams.data.output_format === 'jpeg') ||
		(parsedParams.data.output_compression !== undefined &&
			parsedParams.data.output_format !== 'jpeg' &&
			parsedParams.data.output_format !== 'webp')
	) {
		throw new ImageRelayError({ code: 'INVALID_JOB', kind: 'failed', requestId: input?.requestId ?? 'invalid' });
	}
}

function requestFields(input: GenerateImageInput): Record<string, string | number> {
	const params = paramsSchema.parse(input.params);
	return {
		model: input.model,
		prompt: input.prompt,
		n: input.requestedOutputs,
		...(params.quality === undefined ? {} : { quality: params.quality }),
		...(params.size === undefined ? {} : { size: params.size }),
		...(params.output_format === undefined ? {} : { output_format: params.output_format }),
		...(params.output_compression === undefined
			? {}
			: { output_compression: params.output_compression }),
		...(params.background === undefined ? {} : { background: params.background }),
		...(params.moderation === undefined ? {} : { moderation: params.moderation }),
		...(input.mode !== 'edit' || params.input_fidelity === undefined
			? {}
			: { input_fidelity: params.input_fidelity })
	};
}

function fileExtension(mimeType: ImageRelayInputFile['mimeType']): string {
	if (mimeType === 'image/png') return 'png';
	if (mimeType === 'image/jpeg') return 'jpg';
	return 'webp';
}

function fieldPart(boundary: string, name: string, value: string | number): Buffer {
	return Buffer.from(
		`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${String(value)}\r\n`,
		'utf8'
	);
}

function fileHeader(boundary: string, name: string, file: ImageRelayInputFile): Buffer {
	const base = file.kind === 'mask' ? 'mask' : `reference-${file.position + 1}`;
	return Buffer.from(
		`--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="${base}.${fileExtension(file.mimeType)}"\r\nContent-Type: ${file.mimeType}\r\n\r\n`,
		'utf8'
	);
}

function checkedEditInputs(input: GenerateImageInput): ImageRelayInputFile[] {
	const files = [...(input.inputs ?? [])];
	const references = files
		.filter((file) => file.kind === 'reference')
		.sort((left, right) => left.position - right.position);
	const masks = files.filter((file) => file.kind === 'mask');
	const valid =
		files.length === references.length + masks.length &&
		references.length >= 1 &&
		references.length <= 10 &&
		masks.length <= 1 &&
		new Set(references.map((file) => file.position)).size === references.length &&
		references.every((file, index) => file.position === index) &&
		masks.every((file) => file.position === 0 && file.mimeType === 'image/png') &&
		files.every(
			(file) =>
				typeof file.open === 'function' &&
				Number.isSafeInteger(file.sizeBytes) &&
				file.sizeBytes >= 1 &&
				file.sizeBytes <= 10 * 1024 * 1024
		) &&
		files.reduce((total, file) => total + file.sizeBytes, 0) <= 50 * 1024 * 1024;
	if (!valid) {
		throw new ImageRelayError({ code: 'INVALID_INPUT_FILES', kind: 'failed', requestId: input.requestId });
	}
	return [...references, ...masks];
}

function multipartBody(
	input: GenerateImageInput,
	boundary: string
): { body: AsyncIterable<Uint8Array>; contentLength: number } {
	const fields = requestFields(input);
	const files = checkedEditInputs(input);
	const parts: Buffer[] = Object.entries(fields).map(([name, value]) => fieldPart(boundary, name, value));
	for (const file of files) {
		parts.push(
			fileHeader(
				boundary,
				file.kind === 'mask' ? 'mask' : files.filter((item) => item.kind === 'reference').length === 1 ? 'image' : 'image[]',
				file
			)
		);
	}
	const closing = Buffer.from(`--${boundary}--\r\n`, 'utf8');
	const contentLength =
		parts.reduce((total, part) => total + part.byteLength, 0) +
		files.reduce((total, file) => total + file.sizeBytes + 2, 0) +
		closing.byteLength;

	return {
		contentLength,
		body: (async function* () {
			let partIndex = 0;
			for (const [name, value] of Object.entries(fields)) {
				yield parts[partIndex++]!;
				void name;
				void value;
			}
			for (const file of files) {
				yield parts[partIndex++]!;
				let actualBytes = 0;
				for await (const chunk of await file.open()) {
					if (!(chunk instanceof Uint8Array)) throw new ImageTransportError(true);
					actualBytes += chunk.byteLength;
					if (actualBytes > file.sizeBytes) throw new ImageTransportError(true);
					yield chunk;
				}
				if (actualBytes !== file.sizeBytes) throw new ImageTransportError(true);
				yield Buffer.from('\r\n');
			}
			yield closing;
		})()
	};
}

function destroyBody(body: AsyncIterable<Uint8Array>): void {
	const destroy = (body as { destroy?: (error?: Error) => void }).destroy;
	if (typeof destroy === 'function') {
		try {
			destroy.call(body);
		} catch {
			// The response is already unusable; destruction is best effort.
		}
		return;
	}
	try {
		const returned = body[Symbol.asyncIterator]().return?.();
		if (returned) void Promise.resolve(returned).catch(() => undefined);
	} catch {
		// A custom transport may not expose a cancellable iterator.
	}
}

async function collectBody(
	body: AsyncIterable<Uint8Array>,
	maximumBytes: number,
	signal: AbortSignal
): Promise<Buffer> {
	const chunks: Buffer[] = [];
	let total = 0;
	const abort = (): void => destroyBody(body);
	if (signal.aborted) abort();
	else signal.addEventListener('abort', abort, { once: true });
	try {
		for await (const chunk of body) {
			if (signal.aborted) throw new Error('response aborted');
			if (!(chunk instanceof Uint8Array)) throw new Error('invalid response chunk');
			total += chunk.byteLength;
			if (total > maximumBytes) throw new Error('response too large');
			chunks.push(Buffer.from(chunk));
		}
		return Buffer.concat(chunks, total);
	} catch {
		destroyBody(body);
		for (const chunk of chunks) chunk.fill(0);
		throw new Error('response body unavailable');
	} finally {
		signal.removeEventListener('abort', abort);
	}
}

function isCanonicalBase64(value: string): boolean {
	return (
		value.length > 0 &&
		value.length % 4 === 0 &&
		/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)
	);
}

function decodedBase64Bytes(value: string): number {
	const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
	return (value.length / 4) * 3 - padding;
}

class InvalidImageResponseError extends Error {}

class IncompleteImageResponseError extends Error {}

class OutputConsumerError extends Error {
	constructor(readonly original: unknown) {
		super('Image output consumer failed');
	}
}

function maximumResponseBytes(requestedOutputs: number): number {
	return Math.min(
		MAX_RELAY_RESPONSE_BYTES,
		(MAX_BASE64_RESPONSE_CHARS + MAX_RESPONSE_ITEM_OVERHEAD_BYTES) * requestedOutputs +
			MAX_RESPONSE_OVERHEAD_BYTES
	);
}

function checkedContentLength(
	headers: Readonly<Record<string, string>>,
	maximumBytes: number
): number | undefined {
	const value = headers['content-length'];
	if (value === undefined) return undefined;
	if (!/^(?:0|[1-9]\d*)$/.test(value) || Number(value) > maximumBytes) {
		throw new InvalidImageResponseError();
	}
	return Number(value);
}

function isJsonResponse(headers: Readonly<Record<string, string>>): boolean {
	const contentType = headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase();
	const encoding = headers['content-encoding']?.trim().toLowerCase();
	return contentType === 'application/json' && (encoding === undefined || encoding === 'identity');
}

async function parseImageResponse(
	body: AsyncIterable<Uint8Array>,
	requestedOutputs: number,
	consume: GeneratedImageConsumer,
	signal: AbortSignal,
	expectedBytes?: number
): Promise<number> {
	const maximumBytes = maximumResponseBytes(requestedOutputs);
	const parser = new JSONParser({
		keepStack: false,
		paths: ['$.data.*'],
		stringBufferSize: RESPONSE_PARSE_CHUNK_BYTES
	});
	const emitted: Array<{ position: number; source: GeneratedImageSource }> = [];
	let count = 0;
	let total = 0;
	const abort = (): void => destroyBody(body);
	if (signal.aborted) abort();
	else signal.addEventListener('abort', abort, { once: true });

	parser.onValue = ({ key, value }) => {
		if (key !== count || count >= requestedOutputs || count >= MAX_OUTPUTS) {
			throw new InvalidImageResponseError();
		}
		const parsed = responseItemSchema.safeParse(value);
		if (!parsed.success) throw new InvalidImageResponseError();
		if (parsed.data.b64_json !== undefined) {
			if (
				!isCanonicalBase64(parsed.data.b64_json) ||
				decodedBase64Bytes(parsed.data.b64_json) > MAX_OUTPUT_IMAGE_BYTES
			) {
				throw new InvalidImageResponseError();
			}
			emitted.push({
				position: count,
				source: { base64: parsed.data.b64_json, kind: 'base64' }
			});
			parsed.data.b64_json = '';
		} else if (parsed.data.url !== undefined) {
			emitted.push({ position: count, source: { kind: 'url', url: parsed.data.url } });
		} else {
			throw new InvalidImageResponseError();
		}
		count += 1;
	};

	try {
		for await (const chunk of body) {
			if (signal.aborted) throw new IncompleteImageResponseError();
			if (!(chunk instanceof Uint8Array)) throw new IncompleteImageResponseError();
			total += chunk.byteLength;
			if (total > maximumBytes) throw new InvalidImageResponseError();
			for (let offset = 0; offset < chunk.byteLength; offset += RESPONSE_PARSE_CHUNK_BYTES) {
				try {
					parser.write(chunk.subarray(offset, offset + RESPONSE_PARSE_CHUNK_BYTES));
				} catch (error) {
					throw error instanceof InvalidImageResponseError
						? error
						: new InvalidImageResponseError();
				}
				while (emitted.length > 0) {
					const { position, source } = emitted.shift()!;
					try {
						await consume(source, position);
					} catch (error) {
						throw new OutputConsumerError(error);
					} finally {
						if (source.kind === 'base64') {
							(source as { base64: string }).base64 = '';
						}
					}
				}
			}
		}
		if (expectedBytes !== undefined && total !== expectedBytes) {
			throw new IncompleteImageResponseError();
		}
		if (!parser.isEnded) {
			try {
				parser.end();
			} catch {
				throw new IncompleteImageResponseError();
			}
		}
	} catch (error) {
		destroyBody(body);
		for (const { source } of emitted) {
			if (source.kind === 'base64') (source as { base64: string }).base64 = '';
		}
		if (error instanceof OutputConsumerError) throw error.original;
		if (error instanceof InvalidImageResponseError) throw error;
		throw new IncompleteImageResponseError();
	} finally {
		signal.removeEventListener('abort', abort);
	}

	if (count !== requestedOutputs) throw new InvalidImageResponseError();
	return count;
}

function abortContext(parent: AbortSignal | undefined, timeoutMs: number): {
	cleanup: () => void;
	signal: AbortSignal;
} {
	const controller = new AbortController();
	const abort = () => controller.abort();
	if (parent?.aborted) controller.abort();
	else parent?.addEventListener('abort', abort, { once: true });
	const timer = setTimeout(abort, timeoutMs);
	return {
		cleanup: () => {
			clearTimeout(timer);
			parent?.removeEventListener('abort', abort);
		},
		signal: controller.signal
	};
}

function raceAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) return Promise.reject(new ImageTransportError(true));
	return new Promise<T>((resolve, reject) => {
		const abort = () => reject(new ImageTransportError(true));
		signal.addEventListener('abort', abort, { once: true });
		operation.then(
			(value) => {
				signal.removeEventListener('abort', abort);
				resolve(value);
			},
			(error: unknown) => {
				signal.removeEventListener('abort', abort);
				reject(error);
			}
		);
	});
}

export interface NewApiImageClientOptions {
	downloadResolver?: DnsResolver;
	downloadTimeoutMs?: number;
	downloadTransport?: ImageDownloadTransport;
	relayTimeoutMs?: number;
	resolver?: DnsResolver;
	transport?: ImageRelayTransport;
}

export class NewApiImageClient {
	readonly #downloadResolver: DnsResolver | undefined;
	readonly #downloadTimeoutMs: number;
	readonly #downloadTransport: ImageDownloadTransport;
	readonly #relayTimeoutMs: number;
	readonly #resolver: DnsResolver | undefined;
	readonly #transport: ImageRelayTransport;

	constructor(options: NewApiImageClientOptions = {}) {
		this.#resolver = options.resolver;
		this.#transport = options.transport ?? nodeRelayTransport;
		this.#downloadResolver = options.downloadResolver;
		this.#downloadTransport = options.downloadTransport ?? nodeDownloadTransport;
		this.#relayTimeoutMs = options.relayTimeoutMs ?? DEFAULT_RELAY_TIMEOUT_MS;
		this.#downloadTimeoutMs = options.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;
		if (
			!Number.isSafeInteger(this.#relayTimeoutMs) ||
			this.#relayTimeoutMs < 1 ||
			!Number.isSafeInteger(this.#downloadTimeoutMs) ||
			this.#downloadTimeoutMs < 1
		) {
			throw new Error('Invalid image client timeout');
		}
	}

	async generate(
		input: GenerateImageInput,
		consume: GeneratedImageConsumer,
		beforeDispatch: BeforeImageRelayDispatch
	): Promise<GenerateImageResult> {
		validRelayInput(input);
		if (typeof consume !== 'function' || typeof beforeDispatch !== 'function') {
			throw new ImageRelayError({ code: 'INVALID_JOB', kind: 'failed', requestId: input.requestId });
		}

		const deadline = abortContext(input.signal, this.#relayTimeoutMs);
		try {
			let target: PinnedTarget;
			try {
				target = await raceAbort(
					resolvePinnedInternalTarget(input.baseUrl, this.#resolver),
					deadline.signal
				);
			} catch {
				throw new ImageRelayError({
					code: 'NEW_API_UNREACHABLE',
					kind: 'not_forwarded',
					requestId: input.requestId
				});
			}

			let body: BinaryBody;
			let path: ImageRelayTransportRequest['path'];
			let contentType: string;
			let contentLength: number;
			if (input.mode === 'generation') {
				if ((input.inputs?.length ?? 0) !== 0) {
					throw new ImageRelayError({ code: 'INVALID_INPUT_FILES', kind: 'failed', requestId: input.requestId });
				}
				body = Buffer.from(JSON.stringify(requestFields(input)));
				path = '/v1/images/generations';
				contentType = 'application/json';
				contentLength = body.byteLength;
			} else {
				const boundary = `image-${randomBytes(24).toString('hex')}`;
				const multipart = multipartBody(input, boundary);
				body = multipart.body;
				contentLength = multipart.contentLength;
				contentType = `multipart/form-data; boundary=${boundary}`;
				path = '/v1/images/edits';
			}

			if (deadline.signal.aborted) {
				throw new ImageRelayError({
					code: 'NEW_API_TRANSPORT_ERROR',
					kind: 'not_forwarded',
					requestId: input.requestId
				});
			}
			await beforeDispatch();

			let response: ImageHttpResponse;
			try {
				response = await raceAbort(
					this.#transport({
						body,
						headers: {
							Accept: 'application/json',
							Authorization: `Bearer ${input.apiKey}`,
							'Content-Length': String(contentLength),
							'Content-Type': contentType,
							Host: target.requestHost,
							'X-Image-Attempt-Id': input.attemptId,
							'X-Image-Job-Id': input.jobId,
							'X-Image-Request-Id': input.requestId
						},
						method: 'POST',
						path,
						signal: deadline.signal,
						target
					}),
					deadline.signal
				);
			} catch (error) {
				throw new ImageRelayError({
					code: 'NEW_API_TRANSPORT_ERROR',
					kind: error instanceof ImageTransportError && !error.connected ? 'not_forwarded' : 'uncertain',
					requestId: input.requestId
				});
			}

			if (response.headers[NEW_API_REQUEST_ID_HEADER] !== input.requestId) {
				destroyBody(response.body);
				throw new ImageRelayError({
					code: 'NEW_API_REQUEST_ID_MISMATCH',
					kind: 'uncertain',
					requestId: input.requestId,
					status: response.status
				});
			}

			if (response.status < 200 || response.status >= 300) {
				try {
					const discarded = await collectBody(
						response.body,
						MAX_ERROR_RESPONSE_BYTES,
						deadline.signal
					);
					discarded.fill(0);
				} catch {
					// Classification uses only New API's status and protected marker.
				}
				const safelyNotForwarded =
					SAFE_NOT_FORWARDED_STATUS.has(response.status) &&
					response.headers[IMAGE_RELAY_STATE_HEADER] === 'not_forwarded';
				throw new ImageRelayError({
					code: safelyNotForwarded ? 'NEW_API_NOT_FORWARDED' : 'NEW_API_REJECTED',
					kind: safelyNotForwarded
						? 'not_forwarded'
						: response.status === 408 ||
							response.status >= 500 ||
							SAFE_NOT_FORWARDED_STATUS.has(response.status)
							? 'uncertain'
							: 'failed',
					requestId: input.requestId,
					status: response.status
				});
			}

			try {
				const maximumBytes = maximumResponseBytes(input.requestedOutputs);
				const expectedBytes = checkedContentLength(response.headers, maximumBytes);
				if (!isJsonResponse(response.headers)) throw new InvalidImageResponseError();
				const outputCount = await parseImageResponse(
					response.body,
					input.requestedOutputs,
					consume,
					deadline.signal,
					expectedBytes
				);
				return { outputCount, requestId: input.requestId };
			} catch (error) {
				if (error instanceof IncompleteImageResponseError) {
					throw new ImageRelayError({
						code: 'NEW_API_RESPONSE_INCOMPLETE',
						kind: 'uncertain',
						requestId: input.requestId,
						status: response.status
					});
				}
				if (error instanceof InvalidImageResponseError) {
					destroyBody(response.body);
					throw new ImageRelayError({
						code: 'INVALID_IMAGE_RESPONSE',
						kind: 'failed',
						requestId: input.requestId,
						status: response.status
					});
				}
				throw error;
			}
		} finally {
			deadline.cleanup();
		}
	}

	async materialize(source: GeneratedImageSource, signal?: AbortSignal): Promise<Buffer> {
		if (source.kind === 'base64') {
			if (!isCanonicalBase64(source.base64) || decodedBase64Bytes(source.base64) > MAX_OUTPUT_IMAGE_BYTES) {
				throw new ImageRelayError({ code: 'INVALID_IMAGE_RESPONSE', kind: 'failed', requestId: 'materialize' });
			}
			const decoded = Buffer.from(source.base64, 'base64');
			if (decoded.toString('base64') !== source.base64) {
				decoded.fill(0);
				throw new ImageRelayError({ code: 'INVALID_IMAGE_RESPONSE', kind: 'failed', requestId: 'materialize' });
			}
			return decoded;
		}

		const deadline = abortContext(signal, this.#downloadTimeoutMs);
		try {
			let resolved;
			try {
				resolved = await raceAbort(
					resolvePinnedPublicUrl(source.url, this.#downloadResolver),
					deadline.signal
				);
			} catch {
				throw new ImageRelayError({ code: 'IMAGE_URL_REJECTED', kind: 'failed', requestId: 'materialize' });
			}

			let response: ImageHttpResponse;
			try {
				response = await raceAbort(
					this.#downloadTransport({
						headers: { Accept: 'image/png, image/jpeg, image/webp', Host: resolved.target.requestHost },
						method: 'GET',
						path: resolved.path,
						signal: deadline.signal,
						target: resolved.target
					}),
					deadline.signal
				);
			} catch {
				throw new ImageRelayError({ code: 'IMAGE_DOWNLOAD_FAILED', kind: 'failed', requestId: 'materialize' });
			}
			if (response.status !== 200 || response.headers.location !== undefined) {
				destroyBody(response.body);
				throw new ImageRelayError({ code: 'IMAGE_DOWNLOAD_REJECTED', kind: 'failed', requestId: 'materialize', status: response.status });
			}
			const contentType = response.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase();
			if (!contentType || !ALLOWED_IMAGE_CONTENT_TYPES.has(contentType)) {
				destroyBody(response.body);
				throw new ImageRelayError({ code: 'IMAGE_DOWNLOAD_TYPE', kind: 'failed', requestId: 'materialize', status: response.status });
			}
			const contentEncoding = response.headers['content-encoding'];
			if (contentEncoding !== undefined && contentEncoding.toLowerCase() !== 'identity') {
				destroyBody(response.body);
				throw new ImageRelayError({ code: 'IMAGE_DOWNLOAD_ENCODING', kind: 'failed', requestId: 'materialize', status: response.status });
			}
			const lengthHeader = response.headers['content-length'];
			if (
				lengthHeader !== undefined &&
				(!/^(?:0|[1-9]\d*)$/.test(lengthHeader) || Number(lengthHeader) > MAX_OUTPUT_IMAGE_BYTES)
			) {
				destroyBody(response.body);
				throw new ImageRelayError({ code: 'IMAGE_DOWNLOAD_SIZE', kind: 'failed', requestId: 'materialize', status: response.status });
			}
			try {
				const body = await collectBody(response.body, MAX_OUTPUT_IMAGE_BYTES, deadline.signal);
				if (body.byteLength === 0 || (lengthHeader !== undefined && body.byteLength !== Number(lengthHeader))) {
					body.fill(0);
					throw new Error('download length mismatch');
				}
				return body;
			} catch (error) {
				if (error instanceof ImageRelayError) throw error;
				throw new ImageRelayError({ code: 'IMAGE_DOWNLOAD_INCOMPLETE', kind: 'failed', requestId: 'materialize', status: response.status });
			}
		} finally {
			deadline.cleanup();
		}
	}
}
