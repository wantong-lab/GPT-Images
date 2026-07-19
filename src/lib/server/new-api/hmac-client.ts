import { createHash, createHmac, randomBytes } from 'node:crypto';
import * as http from 'node:http';
import * as https from 'node:https';
import { isIP } from 'node:net';
import { performance } from 'node:perf_hooks';

import {
	resolvePinnedInternalTarget,
	type DnsResolver,
	type PinnedTarget
} from '../security/urls';
import { readSecretFile } from '../security/secret-file';

const INTERNAL_PATH_PREFIX = '/api/image-internal/v1/';
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_REQUEST_BYTES = 1024 * 1024;
export type ImageServiceIdentity = 'web' | 'worker';
export type HmacHttpMethod = 'POST' | 'PUT';

const SERVICE_ROUTES: Readonly<
	Record<ImageServiceIdentity, Readonly<Record<HmacHttpMethod, ReadonlySet<string>>>>
> = {
	web: {
		POST: new Set([
			'/api/image-internal/v1/sso/prepare',
			'/api/image-internal/v1/sso/exchange',
			'/api/image-internal/v1/users/verify',
			'/api/image-internal/v1/tokens/list',
			'/api/image-internal/v1/tokens/models'
		]),
		PUT: new Set(['/api/image-internal/v1/integration/model-readiness'])
	},
	worker: {
		POST: new Set([
			'/api/image-internal/v1/tokens/key',
			'/api/image-internal/v1/logs/lookup'
		]),
		PUT: new Set()
	}
};

export type HmacHttpErrorCode = 'token_ip_not_allowed';

export interface PinnedRequest {
	body: Buffer;
	headers: Readonly<Record<string, string>>;
	maxResponseBytes: number;
	method: HmacHttpMethod;
	path: string;
	target: PinnedTarget;
	timeoutMs: number;
}

export interface PinnedResponse {
	body: Buffer;
	headers?: Readonly<Record<string, string | string[] | undefined>>;
	status: number;
}

export type PinnedTransport = (request: PinnedRequest) => Promise<PinnedResponse>;

export class HmacClientError extends Error {
	constructor(message = 'New API internal request failed') {
		super(message);
		this.name = 'HmacClientError';
	}
}

export class HmacHttpError extends HmacClientError {
	readonly code: HmacHttpErrorCode | undefined;
	readonly status: number;

	constructor(status: number, code?: HmacHttpErrorCode) {
		super('New API internal request was rejected');
		this.name = 'HmacHttpError';
		this.code = code;
		this.status = status;
	}
}

/** @internal Exported so the sensitive-buffer lifecycle has direct regression coverage. */
export class SensitiveResponseChunks {
	#chunks: Buffer[] = [];
	#size = 0;

	append(chunk: Buffer, maximumBytes: number): boolean {
		const nextSize = this.#size + chunk.byteLength;
		if (!Number.isSafeInteger(nextSize) || nextSize > maximumBytes) {
			chunk.fill(0);
			this.clear();
			return false;
		}
		this.#chunks.push(chunk);
		this.#size = nextSize;
		return true;
	}

	clear(): void {
		for (const chunk of this.#chunks) chunk.fill(0);
		this.#chunks.length = 0;
		this.#size = 0;
	}

	concatenate(): Buffer {
		try {
			return Buffer.concat(this.#chunks, this.#size);
		} finally {
			this.clear();
		}
	}
}

function trustedInternalErrorCode(status: number, body: Buffer): HmacHttpErrorCode | undefined {
	if (status !== 403) return undefined;
	try {
		const parsed = JSON.parse(body.toString('utf8')) as unknown;
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
		const error = (parsed as { error?: unknown }).error;
		if (!error || typeof error !== 'object' || Array.isArray(error)) return undefined;
		return (error as { code?: unknown }).code === 'token_ip_not_allowed'
			? 'token_ip_not_allowed'
			: undefined;
	} catch {
		return undefined;
	}
}

export interface HmacClientOptions {
	baseUrl: string;
	maxResponseBytes?: number;
	nonce?: () => string;
	now?: () => number;
	resolver?: DnsResolver;
	revision: number;
	secretReader?: (path: string) => Promise<Buffer>;
	secretFile: string;
	service: ImageServiceIdentity;
	timeoutMs?: number;
	transport?: PinnedTransport;
}

export function sha256Hex(body: Uint8Array): string {
	return createHash('sha256').update(body).digest('hex');
}

export function canonicalHmacRequest(
	method: string,
	path: string,
	timestamp: number,
	nonce: string,
	revision: number | string,
	body: Uint8Array
): string {
	return `${method.toUpperCase()}\n${path}\n${timestamp}\n${nonce}\n${revision}\n${sha256Hex(body)}`;
}

class HmacRequestDeadline {
	readonly #deadlineAt: number;
	readonly #timeout: Promise<never>;
	#closed = false;
	#timedOut = false;
	#timer: ReturnType<typeof setTimeout> | undefined;

	constructor(timeoutMs: number) {
		this.#deadlineAt = performance.now() + timeoutMs;
		this.#timeout = new Promise((_, reject) => {
			this.#timer = setTimeout(() => {
				this.#timedOut = true;
				reject(new HmacClientError());
			}, timeoutMs);
		});
	}

	get expired(): boolean {
		return this.#closed || this.#timedOut || performance.now() >= this.#deadlineAt;
	}

	assertActive(): void {
		if (this.expired) throw new HmacClientError();
	}

	remainingMs(): number {
		this.assertActive();
		return Math.max(1, Math.ceil(this.#deadlineAt - performance.now()));
	}

	wait<T>(operation: Promise<T>): Promise<T> {
		this.assertActive();
		return Promise.race([operation, this.#timeout]);
	}

	close(): void {
		this.#closed = true;
		if (this.#timer) clearTimeout(this.#timer);
		this.#timer = undefined;
	}
}

function validateInternalRoute(
	method: HmacHttpMethod,
	path: string,
	service: ImageServiceIdentity
): void {
	if (
		!path.startsWith(INTERNAL_PATH_PREFIX) ||
		!/^\/api\/image-internal\/v1\/[a-z0-9/-]+$/.test(path) ||
		path.includes('//') ||
		path.endsWith('/') ||
		!SERVICE_ROUTES[service][method].has(path)
	) {
		throw new HmacClientError('New API internal route is not allowed');
	}
}

function nodePinnedTransport(request: PinnedRequest): Promise<PinnedResponse> {
	return new Promise((resolve, reject) => {
		const requestFunction = request.target.protocol === 'https:' ? https.request : http.request;
		let settled = false;
		let responseChunks: SensitiveResponseChunks | undefined;
		const timer: { deadline?: ReturnType<typeof setTimeout> } = {};
		const finish = (callback: () => void) => {
			if (settled) return;
			settled = true;
			if (timer.deadline) clearTimeout(timer.deadline);
			callback();
		};
		const fail = () =>
			finish(() => {
				responseChunks?.clear();
				responseChunks = undefined;
				reject(new HmacClientError());
			});

		const clientRequest = requestFunction(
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
						: undefined
			},
			(response) => {
				if (settled) {
					response.destroy();
					return;
				}
				const chunks = new SensitiveResponseChunks();
				responseChunks = chunks;
				response.on('data', (chunk: Buffer) => {
					if (!chunks.append(chunk, request.maxResponseBytes)) {
						response.destroy();
						fail();
					}
				});
				response.on('end', () => {
					finish(() => {
						try {
							const body = chunks.concatenate();
							responseChunks = undefined;
							resolve({
								body,
								headers: response.headers,
								status: response.statusCode ?? 502
							});
						} catch {
							responseChunks = undefined;
							reject(new HmacClientError());
						}
					});
				});
				response.on('error', fail);
			}
		);

		timer.deadline = setTimeout(() => {
			clientRequest.destroy();
			fail();
		}, request.timeoutMs);
		clientRequest.on('error', fail);
		clientRequest.end(request.body);
	});
}

export class NewApiHmacClient {
	readonly #options: Required<
		Pick<
			HmacClientOptions,
			'maxResponseBytes' | 'nonce' | 'now' | 'secretReader' | 'timeoutMs' | 'transport'
		>
	> &
		Omit<
			HmacClientOptions,
			'maxResponseBytes' | 'nonce' | 'now' | 'secretReader' | 'timeoutMs' | 'transport'
		>;

	constructor(options: HmacClientOptions) {
		const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
		if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new HmacClientError();
		if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes <= 0) throw new HmacClientError();
		if (!Number.isSafeInteger(options.revision) || options.revision <= 0) throw new HmacClientError();
		if (options.service !== 'web' && options.service !== 'worker') throw new HmacClientError();
		this.#options = {
			...options,
			maxResponseBytes,
			nonce: options.nonce ?? (() => randomBytes(32).toString('base64url')),
			now: options.now ?? (() => Date.now()),
			secretReader: options.secretReader ?? readSecretFile,
			timeoutMs,
			transport: options.transport ?? nodePinnedTransport
		};
	}

	async #requestJsonBuffer(
		method: HmacHttpMethod,
		path: string,
		payload: unknown
	): Promise<Buffer> {
		validateInternalRoute(method, path, this.#options.service);
		const deadline = new HmacRequestDeadline(this.#options.timeoutMs);
		try {
			const target = await deadline.wait(
				resolvePinnedInternalTarget(this.#options.baseUrl, this.#options.resolver)
			);
			const body = Buffer.from(JSON.stringify(payload));
			if (body.byteLength > MAX_REQUEST_BYTES) throw new HmacClientError();
			const timestamp = Math.floor(this.#options.now() / 1000);
			if (!Number.isSafeInteger(timestamp) || timestamp <= 0) throw new HmacClientError();
			const nonce = this.#options.nonce();
			if (!/^[A-Za-z0-9_-]{43,128}$/.test(nonce)) throw new HmacClientError();

			const secret = await deadline.wait(
				Promise.resolve()
					.then(() => {
						deadline.assertActive();
						return this.#options.secretReader(this.#options.secretFile);
					})
					.then((loaded) => {
						if (deadline.expired) {
							loaded.fill(0);
							throw new HmacClientError();
						}
						return loaded;
					})
			);
			let signature: string;
			try {
				signature = createHmac('sha256', secret)
					.update(canonicalHmacRequest(method, path, timestamp, nonce, this.#options.revision, body))
					.digest('hex');
			} finally {
				secret.fill(0);
			}

			const transportTimeoutMs = deadline.remainingMs();
			const response = await deadline.wait(
				Promise.resolve()
					.then(() => {
						deadline.assertActive();
							return this.#options.transport({
								body,
								headers: {
									Accept: 'application/json',
									'Content-Length': String(body.byteLength),
									'Content-Type': 'application/json',
									Host: target.requestHost,
									'X-Image-Integration-Revision': String(this.#options.revision),
									'X-Image-Nonce': nonce,
									'X-Image-Service': this.#options.service,
									'X-Image-Signature': signature,
									'X-Image-Timestamp': String(timestamp)
								},
								maxResponseBytes: this.#options.maxResponseBytes,
								method,
								path,
								target,
								timeoutMs: transportTimeoutMs
							});
					})
					.then((received) => {
						if (deadline.expired) {
							received.body.fill(0);
							throw new HmacClientError();
						}
						return received;
					})
			);

			if (response.body.byteLength > this.#options.maxResponseBytes) {
				response.body.fill(0);
				throw new HmacClientError();
			}
			if (response.status < 200 || response.status >= 300) {
				const code = trustedInternalErrorCode(response.status, response.body);
				response.body.fill(0);
				throw new HmacHttpError(response.status, code);
			}
			return response.body;
		} finally {
			deadline.close();
		}
	}

	/**
	 * Give a short-lived caller access to the raw JSON bytes and erase the
	 * response buffer when the callback settles. Worker-only Key responses use
	 * this boundary so the HMAC client cannot retain their body.
	 */
	async withJsonResponse<T>(
		path: string,
		payload: unknown,
		consume: (body: Buffer) => T | Promise<T>
	): Promise<T> {
		const body = await this.#requestJsonBuffer('POST', path, payload);
		try {
			return await consume(body);
		} finally {
			body.fill(0);
		}
	}

	async postJson(path: string, payload: unknown): Promise<unknown> {
		return this.withJsonResponse(path, payload, (body) => {
			try {
				return JSON.parse(body.toString('utf8')) as unknown;
			} catch {
				throw new HmacClientError('New API returned an invalid response');
			}
		});
	}

	async putJson(path: string, payload: unknown): Promise<unknown> {
		const body = await this.#requestJsonBuffer('PUT', path, payload);
		try {
			try {
				return JSON.parse(body.toString('utf8')) as unknown;
			} catch {
				throw new HmacClientError('New API returned an invalid response');
			}
		} finally {
			body.fill(0);
		}
	}
}
