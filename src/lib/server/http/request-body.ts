import { AppError } from '../errors';

const CANONICAL_CONTENT_LENGTH = /^(?:0|[1-9]\d*)$/;

function invalidBody(): AppError {
	return new AppError('INVALID_REQUEST', '请求参数无效。', 400);
}

function declaredLength(request: Request, maximumBytes: number): number | null {
	const value = request.headers.get('Content-Length');
	if (value === null) return null;
	if (!CANONICAL_CONTENT_LENGTH.test(value)) throw invalidBody();
	const parsed = Number(value);
	if (!Number.isSafeInteger(parsed) || parsed > maximumBytes) throw invalidBody();
	return parsed;
}

async function readLimitedBytes(request: Request, maximumBytes: number): Promise<Uint8Array> {
	if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 0) {
		throw new TypeError('maximumBytes is invalid');
	}
	const expected = declaredLength(request, maximumBytes);
	if (!request.body) {
		if (expected !== null && expected !== 0) throw invalidBody();
		return new Uint8Array();
	}

	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const item = await reader.read();
			if (item.done) break;
			const chunk = item.value;
			total += chunk.byteLength;
			if (total > maximumBytes) {
				try {
					await reader.cancel();
				} catch {
					// Preserve the stable invalid-request response.
				}
				throw invalidBody();
			}
			if (chunk.byteLength > 0) chunks.push(chunk);
		}
	} catch (error) {
		if (error instanceof AppError) throw error;
		throw invalidBody();
	} finally {
		reader.releaseLock();
	}
	if (expected !== null && expected !== total) throw invalidBody();

	const body = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		body.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return body;
}

export async function requireEmptyRequestBody(request: Request): Promise<void> {
	await readLimitedBytes(request, 0);
}

export async function readLimitedJsonBody(request: Request, maximumBytes: number): Promise<unknown> {
	const bytes = await readLimitedBytes(request, maximumBytes);
	try {
		const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
		return JSON.parse(text) as unknown;
	} catch {
		throw invalidBody();
	}
}
