import { createHmac, createHash, timingSafeEqual } from 'node:crypto';

import type Redis from 'ioredis';

import { readSecretFile } from '../security/secret-file';
import { canonicalIntegrationRequest } from './protocol';

const NONCE_PATTERN = /^[A-Za-z0-9_-]{43,128}$/;
const SIGNATURE_PATTERN = /^[a-f0-9]{64}$/;
const MAX_CLOCK_SKEW_SECONDS = 30;
const NONCE_TTL_SECONDS = 60;

export interface IntegrationReplayStore {
	claim(digest: string, ttlSeconds: number): Promise<boolean>;
}

export class RedisIntegrationReplayStore implements IntegrationReplayStore {
	constructor(private readonly redis: Redis) {}

	async claim(digest: string, ttlSeconds: number): Promise<boolean> {
		const result = await this.redis.set(`image:integration:nonce:${digest}`, '1', 'EX', ttlSeconds, 'NX');
		return result === 'OK';
	}
}

export class IntegrationAuthenticationError extends Error {
	constructor(readonly unavailable = false) {
		super('Integration request authentication failed');
		this.name = 'IntegrationAuthenticationError';
	}
}

export interface IntegrationRequestAuthenticationOptions {
	now?: () => number;
	replayStore: IntegrationReplayStore;
	secretFile: string;
	secretReader?: (path: string) => Promise<Buffer>;
}

export type IntegrationAuthenticatedRevision =
	| { kind: 'candidate-offer'; version: number }
	| { kind: 'promotion'; revision: number };

function requiredHeader(headers: Headers, name: string): string {
	const value = headers.get(name);
	if (!value) throw new IntegrationAuthenticationError();
	return value;
}

export class IntegrationRequestAuthenticator {
	readonly #now: () => number;
	readonly #secretReader: (path: string) => Promise<Buffer>;

	constructor(private readonly options: IntegrationRequestAuthenticationOptions) {
		this.#now = options.now ?? (() => Date.now());
		this.#secretReader = options.secretReader ?? readSecretFile;
	}

	async verify(
		request: Request,
		body: Uint8Array,
		expectedPath: string
	): Promise<IntegrationAuthenticatedRevision> {
		if (request.method !== 'POST' || new URL(request.url).pathname !== expectedPath) {
			throw new IntegrationAuthenticationError();
		}
		if (requiredHeader(request.headers, 'X-Image-Service') !== 'web') {
			throw new IntegrationAuthenticationError();
		}
		const timestampText = requiredHeader(request.headers, 'X-Image-Timestamp');
		const nonce = requiredHeader(request.headers, 'X-Image-Nonce');
		const revisionText = requiredHeader(request.headers, 'X-Image-Integration-Revision');
		const signature = requiredHeader(request.headers, 'X-Image-Signature');
		if (!/^(?:0|[1-9]\d*)$/.test(timestampText) || !NONCE_PATTERN.test(nonce)) {
			throw new IntegrationAuthenticationError();
		}
		const candidateMatch = /^candidate-offer:([1-9]\d*)$/.exec(revisionText);
		const promotionMatch = /^(?:0|[1-9]\d*)$/.exec(revisionText);
		if ((!candidateMatch && !promotionMatch) || !SIGNATURE_PATTERN.test(signature)) {
			throw new IntegrationAuthenticationError();
		}
		const timestamp = Number(timestampText);
		const revision = candidateMatch ? Number(candidateMatch[1]) : Number(revisionText);
		const nowSeconds = Math.floor(this.#now() / 1_000);
		if (
			!Number.isSafeInteger(timestamp) ||
			!Number.isSafeInteger(revision) ||
			revision < (candidateMatch ? 1 : 0) ||
			Math.abs(nowSeconds - timestamp) > MAX_CLOCK_SKEW_SECONDS
		) {
			throw new IntegrationAuthenticationError();
		}

		let secret: Buffer | undefined;
		try {
			secret = await this.#secretReader(this.options.secretFile);
			const expected = Buffer.from(
				createHmac('sha256', secret)
					.update(
						canonicalIntegrationRequest(
							'POST',
							expectedPath,
							timestamp,
							nonce,
							revisionText,
							body
						)
					)
					.digest('hex')
			);
			const actual = Buffer.from(signature);
			try {
				if (expected.byteLength !== actual.byteLength || !timingSafeEqual(expected, actual)) {
					throw new IntegrationAuthenticationError();
				}
			} finally {
				expected.fill(0);
				actual.fill(0);
			}
		} catch (error) {
			if (error instanceof IntegrationAuthenticationError) throw error;
			throw new IntegrationAuthenticationError(true);
		} finally {
			secret?.fill(0);
		}

		const nonceDigest = createHash('sha256').update(nonce, 'utf8').digest('hex');
		try {
			if (!(await this.options.replayStore.claim(nonceDigest, NONCE_TTL_SECONDS))) {
				throw new IntegrationAuthenticationError();
			}
		} catch (error) {
			if (error instanceof IntegrationAuthenticationError) throw error;
			throw new IntegrationAuthenticationError(true);
		}
		return candidateMatch
			? { kind: 'candidate-offer', version: revision }
			: { kind: 'promotion', revision };
	}
}

export async function readBoundedIntegrationBody(
	request: Request,
	maximumBytes = 16_384
): Promise<Uint8Array> {
	const length = request.headers.get('Content-Length');
	if (length !== null && (!/^(?:0|[1-9]\d*)$/.test(length) || Number(length) > maximumBytes)) {
		throw new IntegrationAuthenticationError();
	}
	if (!request.body) return new Uint8Array();
	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const item = await reader.read();
			if (item.done) break;
			total += item.value.byteLength;
			if (total > maximumBytes) throw new IntegrationAuthenticationError();
			chunks.push(item.value);
		}
	} finally {
		reader.releaseLock();
	}
	if (length !== null && Number(length) !== total) throw new IntegrationAuthenticationError();
	const result = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		result.set(chunk, offset);
		offset += chunk.byteLength;
		chunk.fill(0);
	}
	return result;
}
