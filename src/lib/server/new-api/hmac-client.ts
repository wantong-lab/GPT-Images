import { createHash, createHmac, randomBytes } from 'node:crypto';
import * as http from 'node:http';
import * as https from 'node:https';
import { isIP } from 'node:net';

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
const SERVICE_PATHS: Readonly<Record<ImageServiceIdentity, ReadonlySet<string>>> = {
	web: new Set([
		'/api/image-internal/v1/sso/prepare',
		'/api/image-internal/v1/sso/exchange',
		'/api/image-internal/v1/users/verify',
		'/api/image-internal/v1/tokens/list',
		'/api/image-internal/v1/tokens/models'
	]),
	worker: new Set([
		'/api/image-internal/v1/tokens/key',
		'/api/image-internal/v1/logs/lookup'
	])
};

export type ImageServiceIdentity = 'web' | 'worker';
export type HmacHttpErrorCode = 'token_ip_not_allowed';

export interface PinnedRequest {
	body: Buffer;
	headers: Readonly<Record<string, string>>;
	maxResponseBytes: number;
	method: 'POST';
	path: string;
	target: PinnedTarget;
	timeoutMs: number;
}

export interface PinnedResponse {
	body: Buffer;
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
	body: Uint8Array
): string {
	return `${method.toUpperCase()}\n${path}\n${timestamp}\n${nonce}\n${sha256Hex(body)}`;
}

async function withinDeadline<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
	let timeout: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			operation,
			new Promise<T>((_, reject) => {
				timeout = setTimeout(() => reject(new HmacClientError()), timeoutMs);
			})
		]);
	} finally {
		if (timeout) clearTimeout(timeout);
	}
}

function validateInternalPath(path: string, service: ImageServiceIdentity): void {
	if (
		!path.startsWith(INTERNAL_PATH_PREFIX) ||
		!/^\/api\/image-internal\/v1\/[a-z0-9/-]+$/.test(path) ||
		path.includes('//') ||
		path.endsWith('/') ||
		!SERVICE_PATHS[service].has(path)
	) {
		throw new HmacClientError('New API internal path is not allowed');
	}
}

function nodePinnedTransport(request: PinnedRequest): Promise<PinnedResponse> {
	return new Promise((resolve, reject) => {
		const requestFunction = request.target.protocol === 'https:' ? https.request : http.request;
		let settled = false;
		const timer: { deadline?: ReturnType<typeof setTimeout> } = {};
		const finish = (callback: () => void) => {
			if (settled) return;
			settled = true;
			if (timer.deadline) clearTimeout(timer.deadline);
			callback();
		};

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
				const chunks: Buffer[] = [];
				let size = 0;
				response.on('data', (chunk: Buffer) => {
					size += chunk.byteLength;
					if (size > request.maxResponseBytes) {
						response.destroy();
						finish(() => reject(new HmacClientError()));
						return;
					}
					chunks.push(chunk);
				});
				response.on('end', () => {
					finish(() =>
						resolve({ body: Buffer.concat(chunks, size), status: response.statusCode ?? 502 })
					);
				});
				response.on('error', () => finish(() => reject(new HmacClientError())));
			}
		);

		timer.deadline = setTimeout(() => {
			clientRequest.destroy();
			finish(() => reject(new HmacClientError()));
		}, request.timeoutMs);
		clientRequest.on('error', () => finish(() => reject(new HmacClientError())));
		clientRequest.end(request.body);
	});
}

export class NewApiHmacClient {
	readonly #options: Required<
		Pick<HmacClientOptions, 'maxResponseBytes' | 'nonce' | 'now' | 'timeoutMs' | 'transport'>
	> &
		Omit<HmacClientOptions, 'maxResponseBytes' | 'nonce' | 'now' | 'timeoutMs' | 'transport'>;

	constructor(options: HmacClientOptions) {
		const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
		if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new HmacClientError();
		if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes <= 0) throw new HmacClientError();
		if (options.service !== 'web' && options.service !== 'worker') throw new HmacClientError();
		this.#options = {
			...options,
			maxResponseBytes,
			nonce: options.nonce ?? (() => randomBytes(32).toString('base64url')),
			now: options.now ?? (() => Date.now()),
			timeoutMs,
			transport: options.transport ?? nodePinnedTransport
		};
	}

	async postJson(path: string, payload: unknown): Promise<unknown> {
		validateInternalPath(path, this.#options.service);
		const target = await resolvePinnedInternalTarget(this.#options.baseUrl, this.#options.resolver);
		const body = Buffer.from(JSON.stringify(payload));
		if (body.byteLength > MAX_REQUEST_BYTES) throw new HmacClientError();
		const timestamp = Math.floor(this.#options.now() / 1000);
		if (!Number.isSafeInteger(timestamp) || timestamp <= 0) throw new HmacClientError();
		const nonce = this.#options.nonce();
		if (!/^[A-Za-z0-9_-]{43,128}$/.test(nonce)) throw new HmacClientError();

		const secret = await readSecretFile(this.#options.secretFile);
		let signature: string;
		try {
			signature = createHmac('sha256', secret)
				.update(canonicalHmacRequest('POST', path, timestamp, nonce, body))
				.digest('hex');
		} finally {
			secret.fill(0);
		}

		const response = await withinDeadline(
			this.#options.transport({
				body,
				headers: {
					Accept: 'application/json',
					'Content-Length': String(body.byteLength),
					'Content-Type': 'application/json',
					Host: target.requestHost,
					'X-Image-Nonce': nonce,
					'X-Image-Service': this.#options.service,
					'X-Image-Signature': signature,
					'X-Image-Timestamp': String(timestamp)
				},
				maxResponseBytes: this.#options.maxResponseBytes,
				method: 'POST',
				path,
				target,
				timeoutMs: this.#options.timeoutMs
			}),
			this.#options.timeoutMs
		);

		if (response.body.byteLength > this.#options.maxResponseBytes) throw new HmacClientError();
		if (response.status < 200 || response.status >= 300) {
			throw new HmacHttpError(
				response.status,
				trustedInternalErrorCode(response.status, response.body)
			);
		}

		try {
			return JSON.parse(response.body.toString('utf8')) as unknown;
		} catch {
			throw new HmacClientError('New API returned an invalid response');
		}
	}
}
