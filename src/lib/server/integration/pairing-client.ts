import { createHash, createHmac, randomBytes } from 'node:crypto';

import * as z from 'zod';

import { readSecretFile } from '../security/secret-file';
import { validateInternalBaseUrl } from '../security/urls';

const bundleSchema = z.strictObject({
	web_service_key: z.string().regex(/^[a-f0-9]{64}$/),
	worker_service_key: z.string().regex(/^[a-f0-9]{64}$/)
});

export interface PairingBundle {
	webServiceKey: string;
	workerServiceKey: string;
}

export class PairingAgentError extends Error {
	constructor(readonly code: 'already_viewed' | 'unavailable' = 'unavailable') {
		super('Pairing agent request failed');
		this.name = 'PairingAgentError';
	}
}

export class PairingAgentClient {
	readonly #baseUrl: string;

	constructor(
		baseUrl: string,
		private readonly secretFile: string,
		private readonly request: typeof fetch = fetch,
		private readonly now: () => number = () => Date.now(),
		private readonly nonce: () => string = () => randomBytes(32).toString('base64url')
	) {
		this.#baseUrl = validateInternalBaseUrl(baseUrl);
	}

	async #post(payload: unknown): Promise<Response> {
		const body = Buffer.from(JSON.stringify(payload));
		const secret = await readSecretFile(this.secretFile);
		const timestamp = Math.floor(this.now() / 1_000);
		const nonce = this.nonce();
		const canonical = `POST\n/v1/pairing-bundle\n${timestamp}\n${nonce}\n${createHash('sha256').update(body).digest('hex')}`;
		let signature: string;
		try {
			signature = createHmac('sha256', secret).update(canonical).digest('hex');
		} finally {
			secret.fill(0);
		}
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), 5_000);
		try {
			return await this.request(`${this.#baseUrl}/v1/pairing-bundle`, {
				body,
				headers: {
					'Content-Type': 'application/json',
					'X-Image-Pairing-Nonce': nonce,
					'X-Image-Pairing-Signature': signature,
					'X-Image-Pairing-Timestamp': String(timestamp)
				},
				method: 'POST',
				redirect: 'error',
				signal: controller.signal
			});
		} catch {
			throw new PairingAgentError();
		} finally {
			clearTimeout(timeout);
			body.fill(0);
		}
	}

	async view(epoch: number): Promise<PairingBundle> {
		const response = await this.#post({ action: 'view', epoch });
		if (response.status === 410) throw new PairingAgentError('already_viewed');
		if (!response.ok) throw new PairingAgentError();
		const contentLength = Number(response.headers.get('Content-Length') ?? '0');
		if (!Number.isSafeInteger(contentLength) || contentLength <= 0 || contentLength > 4_096) {
			throw new PairingAgentError();
		}
		const bytes = Buffer.from(await response.arrayBuffer());
		try {
			if (bytes.byteLength !== contentLength) throw new PairingAgentError();
			const parsed = bundleSchema.safeParse(JSON.parse(bytes.toString('utf8')));
			if (!parsed.success || parsed.data.web_service_key === parsed.data.worker_service_key) {
				throw new PairingAgentError();
			}
			return {
				webServiceKey: parsed.data.web_service_key,
				workerServiceKey: parsed.data.worker_service_key
			};
		} catch (error) {
			if (error instanceof PairingAgentError) throw error;
			throw new PairingAgentError();
		} finally {
			bytes.fill(0);
		}
	}

	async seal(): Promise<void> {
		const response = await this.#post({ action: 'seal' });
		if (!response.ok) throw new PairingAgentError();
	}
}
