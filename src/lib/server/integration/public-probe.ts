import { validateNewApiPublicOrigin } from '../security/urls';

export class PublicEntryProbeError extends Error {
	constructor() {
		super('New API public entry probe failed');
		this.name = 'PublicEntryProbeError';
	}
}

const MAX_UNAUTHENTICATED_RESPONSE_BYTES = 1024;

function hasNoStore(headers: Headers): boolean {
	return (headers.get('Cache-Control') ?? '')
		.split(',')
		.some((directive) => directive.trim().toLowerCase() === 'no-store');
}

function isJsonResponse(headers: Headers): boolean {
	return headers.get('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase() === 'application/json';
}

async function readBoundedJson(response: Response): Promise<unknown> {
	const declaredLength = response.headers.get('Content-Length');
	if (declaredLength !== null) {
		const parsed = Number(declaredLength);
		if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_UNAUTHENTICATED_RESPONSE_BYTES) {
			throw new PublicEntryProbeError();
		}
	}
	if (!response.body) throw new PublicEntryProbeError();

	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		while (true) {
			const next = await reader.read();
			if (next.done) break;
			if (!next.value) continue;
			size += next.value.byteLength;
			if (size > MAX_UNAUTHENTICATED_RESPONSE_BYTES) {
				await reader.cancel().catch(() => undefined);
				throw new PublicEntryProbeError();
			}
			chunks.push(next.value);
		}
	} finally {
		reader.releaseLock();
	}

	const encoded = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		encoded.set(chunk, offset);
		offset += chunk.byteLength;
	}
	try {
		return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(encoded)) as unknown;
	} catch {
		throw new PublicEntryProbeError();
	} finally {
		encoded.fill(0);
	}
}

export interface PublicEntryProbe {
	probe(newApiPublicUrl: string, sveltePublicUrl: string): Promise<void>;
}

export class FetchPublicEntryProbe implements PublicEntryProbe {
	constructor(
		private readonly request: typeof fetch = fetch,
		private readonly timeoutMs = 10_000
	) {}

	async probe(newApiPublicUrl: string, sveltePublicUrl: string): Promise<void> {
		const newApiOrigin = validateNewApiPublicOrigin(newApiPublicUrl);
		const svelteOrigin = new URL(sveltePublicUrl).origin;
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
		try {
			const response = await this.request(`${newApiOrigin}/api/image-sso/authorize`, {
				cache: 'no-store',
				credentials: 'omit',
				headers: { Accept: 'text/html,application/json' },
				redirect: 'manual',
				signal: controller.signal
			});
			if (response.status === 401) {
				const body = await readBoundedJson(response);
				if (
					!isJsonResponse(response.headers) ||
					!hasNoStore(response.headers) ||
					typeof body !== 'object' ||
					body === null ||
					Array.isArray(body) ||
					Object.keys(body).length !== 1 ||
					(body as Record<string, unknown>).error !== 'authentication required'
				) {
					throw new PublicEntryProbeError();
				}
				return;
			}
			if (response.status !== 302 && response.status !== 303) throw new PublicEntryProbeError();
			const rawLocation = response.headers.get('Location');
			if (!rawLocation) throw new PublicEntryProbeError();
			const location = new URL(rawLocation, newApiOrigin);
			if (location.username || location.password || location.hash) throw new PublicEntryProbeError();
				const allowedLogin =
					location.origin === newApiOrigin &&
					(location.pathname === '/login' || location.pathname === '/sign-in') &&
					location.searchParams.get('redirect') === '/api/image-sso/authorize';
			const allowedSvelte =
				location.origin === svelteOrigin &&
				location.pathname === '/auth/start' &&
				location.searchParams.has('request');
			if (!allowedLogin && !allowedSvelte) throw new PublicEntryProbeError();
		} catch (error) {
			if (error instanceof PublicEntryProbeError) throw error;
			throw new PublicEntryProbeError();
		} finally {
			clearTimeout(timeout);
		}
	}
}
