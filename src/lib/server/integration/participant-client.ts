import { createHmac, randomBytes } from 'node:crypto';
import * as http from 'node:http';
import * as https from 'node:https';
import { isIP } from 'node:net';

import type * as z from 'zod';

import { readSecretFile } from '../security/secret-file';
import {
	resolvePinnedInternalTarget,
	type DnsResolver,
	type PinnedTarget
} from '../security/urls';
import {
	assertMatchingProbe,
	assertMatchingReceipt,
	canonicalIntegrationRequest,
	currentManifestSchema,
	integrationProbeResponseSchema,
	participantStatusSchema,
	promotionReceiptSchema,
	type CurrentManifest,
	type ParticipantStatus,
	type PromotionEnvelope,
	type PromotionReceipt
} from './protocol';

const INTEGRATION_ROOT = '/api/image-internal/v1/integration';
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_REQUEST_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;

const WEB_PATHS = new Set([
	`${INTEGRATION_ROOT}/ack`,
	`${INTEGRATION_ROOT}/commit`,
	`${INTEGRATION_ROOT}/current-manifest`,
	`${INTEGRATION_ROOT}/prepare`,
	`${INTEGRATION_ROOT}/probe/web`,
	`${INTEGRATION_ROOT}/status`
]);
const WORKER_PATHS = new Set([`${INTEGRATION_ROOT}/probe/worker`]);

export type IntegrationParticipantIdentity = 'web' | 'worker';

interface IntegrationPinnedRequest {
	body: Buffer;
	headers: Readonly<Record<string, string>>;
	method: 'GET' | 'POST';
	path: string;
	target: PinnedTarget;
	timeoutMs: number;
}

interface IntegrationPinnedResponse {
	body: Buffer;
	status: number;
}

export type IntegrationPinnedTransport = (
	request: IntegrationPinnedRequest
) => Promise<IntegrationPinnedResponse>;

export class IntegrationParticipantError extends Error {
	constructor(readonly status?: number) {
		super('New API integration participant is unavailable');
		this.name = 'IntegrationParticipantError';
	}
}

export interface NewApiIntegrationClientOptions {
	baseUrl: string;
	identity: IntegrationParticipantIdentity;
	nonce?: () => string;
	now?: () => number;
	resolver?: DnsResolver;
	secretFile: string;
	secretReader?: (path: string) => Promise<Buffer>;
	timeoutMs?: number;
	transport?: IntegrationPinnedTransport;
}

function allowedPath(path: string, identity: IntegrationParticipantIdentity): boolean {
	return (identity === 'web' ? WEB_PATHS : WORKER_PATHS).has(path);
}

function pinnedTransport(request: IntegrationPinnedRequest): Promise<IntegrationPinnedResponse> {
	return new Promise((resolve, reject) => {
		const requestFunction = request.target.protocol === 'https:' ? https.request : http.request;
		let settled = false;
		let size = 0;
		const chunks: Buffer[] = [];
		const clear = () => {
			for (const chunk of chunks) chunk.fill(0);
			chunks.length = 0;
		};
		const fail = () => {
			if (settled) return;
			settled = true;
			clear();
			reject(new IntegrationParticipantError());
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
				response.on('data', (chunk: Buffer) => {
					size += chunk.byteLength;
					if (size > MAX_RESPONSE_BYTES) {
						chunk.fill(0);
						response.destroy();
						fail();
						return;
					}
					chunks.push(chunk);
				});
				response.on('error', fail);
				response.on('end', () => {
					if (settled) return;
					settled = true;
					try {
						const body = Buffer.concat(chunks, size);
						clear();
						resolve({ body, status: response.statusCode ?? 502 });
					} catch {
						clear();
						reject(new IntegrationParticipantError());
					}
				});
			}
		);
		const timeout = setTimeout(() => {
			clientRequest.destroy();
			fail();
		}, request.timeoutMs);
		clientRequest.once('close', () => clearTimeout(timeout));
		clientRequest.on('error', fail);
		if (request.method === 'GET') {
			clientRequest.end();
		} else {
			clientRequest.end(request.body);
		}
	});
}

export interface IntegrationParticipant {
	ack(promotion: PromotionEnvelope, commitReceipt: PromotionReceipt): Promise<PromotionReceipt>;
	commit(promotion: PromotionEnvelope, prepareReceipt: PromotionReceipt): Promise<PromotionReceipt>;
	manifest(currentRevision: number): Promise<CurrentManifest>;
	prepare(promotion: PromotionEnvelope): Promise<PromotionReceipt>;
	probe(promotion: PromotionEnvelope): Promise<void>;
	status(promotion: PromotionEnvelope): Promise<ParticipantStatus>;
}

export class NewApiIntegrationClient implements IntegrationParticipant {
	readonly #identity: IntegrationParticipantIdentity;
	readonly #nonce: () => string;
	readonly #now: () => number;
	readonly #secretReader: (path: string) => Promise<Buffer>;
	readonly #timeoutMs: number;
	readonly #transport: IntegrationPinnedTransport;

	constructor(private readonly options: NewApiIntegrationClientOptions) {
		this.#identity = options.identity;
		this.#nonce = options.nonce ?? (() => randomBytes(32).toString('base64url'));
		this.#now = options.now ?? (() => Date.now());
		this.#secretReader = options.secretReader ?? readSecretFile;
		this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		this.#transport = options.transport ?? pinnedTransport;
		if (!Number.isSafeInteger(this.#timeoutMs) || this.#timeoutMs <= 0) {
			throw new IntegrationParticipantError();
		}
	}

	async #request<T>(
		method: 'GET' | 'POST',
		path: string,
		revision: number,
		payload: unknown,
		schema: z.ZodType<T>
	): Promise<T> {
		if (!allowedPath(path, this.#identity) || !Number.isSafeInteger(revision) || revision < 0) {
			throw new IntegrationParticipantError();
		}
		let target: PinnedTarget;
		try {
			target = await resolvePinnedInternalTarget(this.options.baseUrl, this.options.resolver);
		} catch {
			throw new IntegrationParticipantError();
		}
		const body = payload === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(payload));
		if (body.byteLength > MAX_REQUEST_BYTES) {
			body.fill(0);
			throw new IntegrationParticipantError();
		}
		const timestamp = Math.floor(this.#now() / 1_000);
		const nonce = this.#nonce();
		if (!Number.isSafeInteger(timestamp) || timestamp <= 0 || !/^[A-Za-z0-9_-]{43,128}$/.test(nonce)) {
			body.fill(0);
			throw new IntegrationParticipantError();
		}
		let secret: Buffer | undefined;
		let response: IntegrationPinnedResponse | undefined;
		try {
			secret = await this.#secretReader(this.options.secretFile);
			const signature = createHmac('sha256', secret)
				.update(canonicalIntegrationRequest(method, path, timestamp, nonce, revision, body))
				.digest('hex');
			const headers: Record<string, string> = {
				Accept: 'application/json',
				Host: target.requestHost,
				'X-Image-Integration-Revision': String(revision),
				'X-Image-Nonce': nonce,
				'X-Image-Service': this.#identity,
				'X-Image-Signature': signature,
				'X-Image-Timestamp': String(timestamp)
			};
			if (method === 'POST') {
				headers['Content-Length'] = String(body.byteLength);
				headers['Content-Type'] = 'application/json';
			}
			response = await this.#transport({
				body,
				headers,
				path,
				method,
				target,
				timeoutMs: this.#timeoutMs
			});
			if (response.status < 200 || response.status >= 300) {
				throw new IntegrationParticipantError(response.status);
			}
			let decoded: unknown;
			try {
				decoded = JSON.parse(response.body.toString('utf8')) as unknown;
			} catch {
				throw new IntegrationParticipantError();
			}
			const parsed = schema.safeParse(decoded);
			if (!parsed.success) throw new IntegrationParticipantError();
			return parsed.data;
		} catch (error) {
			if (error instanceof IntegrationParticipantError) throw error;
			throw new IntegrationParticipantError();
		} finally {
			body.fill(0);
			secret?.fill(0);
			response?.body.fill(0);
		}
	}

	async #post<T>(path: string, revision: number, payload: unknown, schema: z.ZodType<T>): Promise<T> {
		return this.#request('POST', path, revision, payload, schema);
	}

	async probe(promotion: PromotionEnvelope): Promise<void> {
		const suffix = this.#identity === 'web' ? 'web' : 'worker';
		const response = await this.#post(
			`${INTEGRATION_ROOT}/probe/${suffix}`,
			promotion.revision,
			promotion,
			integrationProbeResponseSchema
		);
		assertMatchingProbe(response, promotion);
	}

	async prepare(promotion: PromotionEnvelope): Promise<PromotionReceipt> {
		if (this.#identity !== 'web') throw new IntegrationParticipantError();
		const receipt = await this.#post(
			`${INTEGRATION_ROOT}/prepare`,
			promotion.revision,
			promotion,
			promotionReceiptSchema
		);
		assertMatchingReceipt(receipt, promotion, 'prepared');
		return receipt;
	}

	async commit(
		promotion: PromotionEnvelope,
		prepareReceipt: PromotionReceipt
	): Promise<PromotionReceipt> {
		if (this.#identity !== 'web') throw new IntegrationParticipantError();
		const receipt = await this.#post(
			`${INTEGRATION_ROOT}/commit`,
			promotion.revision,
			{ prepare_receipt: prepareReceipt, promotion },
			promotionReceiptSchema
		);
		assertMatchingReceipt(receipt, promotion, 'committed');
		return receipt;
	}

	async ack(
		promotion: PromotionEnvelope,
		commitReceipt: PromotionReceipt
	): Promise<PromotionReceipt> {
		if (this.#identity !== 'web') throw new IntegrationParticipantError();
		const receipt = await this.#post(
			`${INTEGRATION_ROOT}/ack`,
			promotion.revision,
			{ commit_receipt: commitReceipt, promotion },
			promotionReceiptSchema
		);
		assertMatchingReceipt(receipt, promotion, 'acked');
		return receipt;
	}

	async status(promotion: PromotionEnvelope): Promise<ParticipantStatus> {
		if (this.#identity !== 'web') throw new IntegrationParticipantError();
		const status = await this.#post(
			`${INTEGRATION_ROOT}/status`,
			promotion.revision,
			{
				candidate_digest: promotion.candidate_digest,
				promotion_id: promotion.promotion_id,
				promotion_nonce: promotion.promotion_nonce,
				revision: promotion.revision
			},
			participantStatusSchema
		);
		if (status.promotion_id !== promotion.promotion_id || status.revision !== promotion.revision) {
			throw new IntegrationParticipantError();
		}
		return status;
	}

	manifest(currentRevision: number): Promise<CurrentManifest> {
		if (this.#identity !== 'web') return Promise.reject(new IntegrationParticipantError());
		return this.#request(
			'GET',
			`${INTEGRATION_ROOT}/current-manifest`,
			currentRevision,
			undefined,
			currentManifestSchema
		);
	}
}
