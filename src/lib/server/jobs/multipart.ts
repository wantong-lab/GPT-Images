import Busboy, { type BusboyFileStream } from '@fastify/busboy';

import { AppError } from '../errors';

export const MAX_JOB_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_JOB_FILES_BYTES = 50 * 1024 * 1024;
export const MAX_MULTIPART_REQUEST_BYTES = 52 * 1024 * 1024;
const MAX_REQUEST_FIELD_BYTES = 64 * 1024;
const MAX_FILE_PARTS = 11;
const MAX_MULTIPART_PARTS = 12;

export type JobMultipartFileKind = 'mask' | 'reference';

export interface JobMultipartFilePart {
	readonly data: AsyncIterable<Uint8Array>;
	readonly declaredMimeType: string;
	readonly kind: JobMultipartFileKind;
	readonly originalName: string;
	readonly position: number;
}

export interface JobMultipartSink<Stored> {
	/** A rejected write must clean up any partial object for which it cannot return a handle. */
	write(part: JobMultipartFilePart): Promise<Stored>;
	remove(stored: Stored): Promise<void>;
}

export interface ParsedJobMultipartFile<Stored> {
	readonly declaredMimeType: string;
	readonly kind: JobMultipartFileKind;
	readonly originalName: string;
	readonly position: number;
	readonly stored: Stored;
}

export interface ParsedJobMultipartRequest<Stored> {
	readonly images: Array<ParsedJobMultipartFile<Stored>>;
	readonly mask: ParsedJobMultipartFile<Stored> | null;
	readonly request: Record<string, unknown>;
}

function invalidRequest(): AppError {
	return new AppError('INVALID_REQUEST', 'Invalid multipart request.', 400);
}

function uploadTooLarge(maxBytes: number): AppError {
	return new AppError('UPLOAD_TOO_LARGE', 'Upload is too large.', 413, { max_bytes: maxBytes });
}

function internalError(): AppError {
	return new AppError('INTERNAL_ERROR', 'Multipart storage failed.', 500);
}

function canonicalContentLength(value: string | null): number | undefined {
	if (value === null) return undefined;
	if (!/^(?:0|[1-9]\d*)$/.test(value)) throw invalidRequest();
	const parsed = Number(value);
	if (!Number.isSafeInteger(parsed)) throw invalidRequest();
	return parsed;
}

function replaceControlCharacters(value: string): string {
	return Array.from(value, (character) => {
		const codePoint = character.codePointAt(0) ?? 0;
		return codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f) ? '_' : character;
	}).join('');
}

function sanitizeOriginalName(value: string): string {
	const normalized = value.normalize('NFKC').replaceAll('\\', '/');
	const leaf = replaceControlCharacters(normalized.split('/').at(-1) ?? '');
	let sanitized = '';
	let bytes = 0;
	for (const character of leaf) {
		const characterBytes = Buffer.byteLength(character, 'utf8');
		if (bytes + characterBytes > 255) break;
		sanitized += character;
		bytes += characterBytes;
	}
	return sanitized.length > 0 ? sanitized : 'upload';
}

function jsonObject(value: string): Record<string, unknown> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(value);
	} catch {
		throw invalidRequest();
	}
	if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw invalidRequest();
	return parsed as Record<string, unknown>;
}

async function cancelBody(request: Request): Promise<void> {
	try {
		if (request.body && !request.body.locked) await request.body.cancel();
	} catch {
		// Cancellation is best effort and must not replace the stable public error.
	}
}

async function removeCompleted<Stored>(
	completed: Array<ParsedJobMultipartFile<Stored>>,
	sink: JobMultipartSink<Stored>
): Promise<void> {
	for (let index = completed.length - 1; index >= 0; index -= 1) {
		try {
			await sink.remove(completed[index]!.stored);
		} catch {
			// Preserve the parsing/storage failure; cleanup can be reconciled later.
		}
	}
}

/**
 * Stream and validate the multipart envelope. The caller owns successful sink
 * objects; every failed parse removes all objects whose writes completed.
 */
export async function parseJobMultipartRequest<Stored>(
	request: Request,
	sink: JobMultipartSink<Stored>
): Promise<ParsedJobMultipartRequest<Stored>> {
	if (!sink || typeof sink.write !== 'function' || typeof sink.remove !== 'function') {
		await cancelBody(request);
		throw internalError();
	}

	const contentEncoding = request.headers.get('content-encoding');
	if (contentEncoding !== null && contentEncoding.trim().toLowerCase() !== 'identity') {
		await cancelBody(request);
		throw invalidRequest();
	}

	let declaredLength: number | undefined;
	try {
		declaredLength = canonicalContentLength(request.headers.get('content-length'));
	} catch (error) {
		await cancelBody(request);
		throw error;
	}
	if (declaredLength !== undefined && declaredLength > MAX_MULTIPART_REQUEST_BYTES) {
		await cancelBody(request);
		throw uploadTooLarge(MAX_MULTIPART_REQUEST_BYTES);
	}
	if (!request.body || request.bodyUsed) {
		await cancelBody(request);
		throw invalidRequest();
	}

	const contentType = request.headers.get('content-type');
	let parser: ReturnType<typeof Busboy>;
	try {
		parser = Busboy({
			headers: { 'content-type': contentType ?? '' },
			limits: {
				fieldNameSize: 32,
				fieldSize: MAX_REQUEST_FIELD_BYTES,
				fields: 1,
				fileSize: MAX_JOB_FILE_BYTES,
				files: MAX_FILE_PARTS,
				headerPairs: 32,
				headerSize: 16 * 1024,
				parts: MAX_MULTIPART_PARTS
			},
			preservePath: true
		});
	} catch {
		await cancelBody(request);
		throw invalidRequest();
	}

	const reader = request.body.getReader();
	const activeStreams = new Set<BusboyFileStream>();
	const completed: Array<ParsedJobMultipartFile<Stored>> = [];
	const images: Array<ParsedJobMultipartFile<Stored>> = [];
	let mask: ParsedJobMultipartFile<Stored> | null = null;
	let parsedRequest: Record<string, unknown> | undefined;
	let referenceCount = 0;
	let maskCount = 0;
	let totalFileBytes = 0;
	let failure: AppError | undefined;
	let signalFailure!: () => void;
	const failureSignal = new Promise<void>((resolve) => {
		signalFailure = resolve;
	});
	let writeChain = Promise.resolve();

	const fail = (error: AppError): void => {
		if (failure) return;
		failure = error;
		signalFailure();
		for (const stream of activeStreams) stream.destroy();
		parser.destroy();
	};

	const parserDone = new Promise<void>((resolve) => {
		let settled = false;
		const done = () => {
			if (settled) return;
			settled = true;
			resolve();
		};
		parser.once('finish', done);
		parser.once('close', done);
		parser.once('error', () => {
			fail(invalidRequest());
			done();
		});
	});

	parser.on('partsLimit', () => fail(invalidRequest()));
	parser.on('filesLimit', () => fail(invalidRequest()));
	parser.on('fieldsLimit', () => fail(invalidRequest()));

	parser.on('field', (fieldName, value, fieldNameTruncated, valueTruncated) => {
		if (
			failure ||
			fieldName !== 'request' ||
			fieldNameTruncated ||
			valueTruncated ||
			parsedRequest !== undefined
		) {
			fail(invalidRequest());
			return;
		}
		try {
			parsedRequest = jsonObject(value);
		} catch {
			fail(invalidRequest());
		}
	});

	parser.on('file', (fieldName, stream, filename, _transferEncoding, mimeType) => {
		stream.pause();
		activeStreams.add(stream);
		let kind: JobMultipartFileKind;
		let position: number;
		if (fieldName === 'images' && referenceCount < 10) {
			kind = 'reference';
			position = referenceCount;
			referenceCount += 1;
		} else if (fieldName === 'mask' && maskCount === 0) {
			kind = 'mask';
			position = 0;
			maskCount += 1;
		} else {
			fail(invalidRequest());
			stream.destroy();
			activeStreams.delete(stream);
			return;
		}

		const metadata = {
			declaredMimeType: mimeType,
			kind,
			originalName: sanitizeOriginalName(filename ?? ''),
			position
		};
		writeChain = writeChain.then(async () => {
			if (failure) {
				stream.destroy();
				activeStreams.delete(stream);
				return;
			}
			let fullyConsumed = false;
			const data = (async function* (): AsyncGenerator<Uint8Array> {
				try {
					for await (const chunk of stream) {
						if (failure) throw failure;
						const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk as ArrayBuffer);
						totalFileBytes += bytes.byteLength;
						if (totalFileBytes > MAX_JOB_FILES_BYTES) throw uploadTooLarge(MAX_JOB_FILES_BYTES);
						yield bytes;
					}
					if (stream.truncated) throw uploadTooLarge(MAX_JOB_FILE_BYTES);
					fullyConsumed = true;
				} catch (error) {
					if (error instanceof AppError) throw error;
					throw invalidRequest();
				}
			})();

			try {
				const stored = await sink.write({ ...metadata, data });
				if (!fullyConsumed) throw internalError();
				const result = { ...metadata, stored };
				completed.push(result);
				if (kind === 'reference') images[position] = result;
				else mask = result;
			} catch (error) {
				fail(error instanceof AppError ? error : internalError());
			} finally {
				activeStreams.delete(stream);
				if (!stream.destroyed && !stream.readableEnded) stream.destroy();
			}
		});
	});

	let rawBytes = 0;
	try {
		while (!failure) {
			const outcome = await Promise.race([
				reader.read().then(
					(result) => ({ kind: 'read' as const, result }),
					() => ({ kind: 'read-error' as const })
				),
				failureSignal.then(() => ({ kind: 'failed' as const }))
			]);
			if (outcome.kind === 'failed') break;
			if (outcome.kind === 'read-error') {
				fail(invalidRequest());
				break;
			}
			if (outcome.result.done) break;
			rawBytes += outcome.result.value.byteLength;
			if (rawBytes > MAX_MULTIPART_REQUEST_BYTES) {
				fail(uploadTooLarge(MAX_MULTIPART_REQUEST_BYTES));
				break;
			}
			let accepted = false;
			try {
				accepted = parser.write(outcome.result.value);
			} catch {
				fail(invalidRequest());
				break;
			}
			if (!accepted && !failure) {
				await Promise.race([
					new Promise<void>((resolve) => parser.once('drain', resolve)),
					failureSignal
				]);
			}
		}

		if (!failure) {
			try {
				parser.end();
			} catch {
				fail(invalidRequest());
			}
		}
		if (failure) parser.destroy();
		await parserDone;
		await writeChain;
		if (!failure && parsedRequest === undefined) fail(invalidRequest());
	} catch {
		fail(invalidRequest());
	}

	if (failure) {
		// Some request-body implementations do not settle their cancellation
		// promise after a multipart parser stops under backpressure. Initiating
		// cancellation is sufficient; never let an untrusted source delay the
		// stable error response indefinitely.
		void reader.cancel().catch(() => undefined);
		parser.destroy();
		await writeChain;
		await removeCompleted(completed, sink);
		try {
			reader.releaseLock();
		} catch {
			// A deliberately non-settling source may keep a read pending after cancel.
		}
		throw failure;
	}

	reader.releaseLock();
	return { images, mask, request: parsedRequest! };
}
