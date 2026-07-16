import { describe, expect, it, vi } from 'vitest';

import {
	MAX_JOB_FILE_BYTES,
	MAX_JOB_FILES_BYTES,
	MAX_MULTIPART_REQUEST_BYTES,
	parseJobMultipartRequest,
	type JobMultipartFilePart,
	type JobMultipartSink
} from '$lib/server/jobs/multipart';

const JOBS_URL = 'https://images.example.test/api/v1/jobs';
const PNG_1X1 = Buffer.from(
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAFAgI/9TzsAAAAAElFTkSuQmCC',
	'base64'
);
const validJobRequest = {
	model: 'gpt-image-1',
	n: 1,
	prompt: 'Create a product image',
	token_id: 42
};

interface StoredPart {
	bytes: number;
	kind: JobMultipartFilePart['kind'];
	name: string;
	position: number;
}

async function byteLength(data: AsyncIterable<Uint8Array>): Promise<number> {
	let total = 0;
	for await (const chunk of data) total += chunk.byteLength;
	return total;
}

function sinkFixture(): JobMultipartSink<StoredPart> & {
	remove: ReturnType<typeof vi.fn>;
	write: ReturnType<typeof vi.fn>;
} {
	const remove = vi.fn(async () => undefined);
	const write = vi.fn(async (part: JobMultipartFilePart): Promise<StoredPart> => ({
		bytes: await byteLength(part.data),
		kind: part.kind,
		name: part.originalName,
		position: part.position
	}));
	return { remove, write };
}

function multipartRequest(form: FormData, headers?: HeadersInit): Request {
	return new Request(JOBS_URL, {
		body: form,
		headers,
		method: 'POST'
	});
}

function appendRequest(form: FormData, value: object = validJobRequest): void {
	form.append('request', JSON.stringify(value));
}

function appendFile(form: FormData, field: 'images' | 'mask', data: BlobPart, name: string): void {
	form.append(field, new Blob([data], { type: 'image/png' }), name);
}

function streamRequest(body: ReadableStream<Uint8Array>, contentType: string): Request {
	return new Request(JOBS_URL, {
		body,
		duplex: 'half',
		headers: { 'Content-Type': contentType },
		method: 'POST'
	} as RequestInit & { duplex: 'half' });
}

function chunkedOversizedMultipartRequest(): Request {
	const reusableChunk = new Uint8Array(1024 * 1024).fill(0x61);
	let remaining = MAX_MULTIPART_REQUEST_BYTES + 1;
	const body = new ReadableStream<Uint8Array>({
		pull(controller) {
			if (remaining === 0) {
				controller.close();
				return;
			}
			const length = Math.min(remaining, reusableChunk.byteLength);
			controller.enqueue(length === reusableChunk.byteLength ? reusableChunk : reusableChunk.subarray(0, length));
			remaining -= length;
		}
	});
	return streamRequest(body, 'multipart/form-data; boundary=boundary-never-present');
}

function rawFileMultipart(options: {
	data?: Uint8Array;
	field?: string;
	filename: string;
	mimeType?: string;
}): Request {
	const boundary = 'raw-fixture-boundary';
	const head = Buffer.from(
		`--${boundary}\r\nContent-Disposition: form-data; name="${options.field ?? 'images'}"; filename="${options.filename}"\r\nContent-Type: ${options.mimeType ?? 'image/png'}\r\n\r\n`,
		'utf8'
	);
	const requestField = Buffer.from(
		`\r\n--${boundary}\r\nContent-Disposition: form-data; name="request"\r\n\r\n${JSON.stringify(validJobRequest)}\r\n--${boundary}--\r\n`,
		'utf8'
	);
	return new Request(JOBS_URL, {
		body: Buffer.concat([head, options.data ?? PNG_1X1, requestField]),
		headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
		method: 'POST'
	});
}

describe('parseJobMultipartRequest', () => {
	it('uses the documented production limits', () => {
		expect(MAX_JOB_FILE_BYTES).toBe(10 * 1024 * 1024);
		expect(MAX_JOB_FILES_BYTES).toBe(50 * 1024 * 1024);
		expect(MAX_MULTIPART_REQUEST_BYTES).toBe(52 * 1024 * 1024);
	});

	it('parses files before or after request JSON and preserves reference order', async () => {
		const form = new FormData();
		appendFile(form, 'images', PNG_1X1, 'first.png');
		appendRequest(form);
		appendFile(form, 'images', PNG_1X1, 'second.png');
		const sink = sinkFixture();

		const parsed = await parseJobMultipartRequest(multipartRequest(form), sink);

		expect(parsed.request).toEqual(validJobRequest);
		expect(parsed.images.map((image) => image.position)).toEqual([0, 1]);
		expect(parsed.images.map((image) => image.originalName)).toEqual(['first.png', 'second.png']);
		expect(parsed.images.map((image) => image.stored.name)).toEqual(['first.png', 'second.png']);
		expect(parsed.mask).toBeNull();
		expect(sink.write).toHaveBeenCalledTimes(2);
	});

	it('releases the request body reader lock after a successful parse', async () => {
		const form = new FormData();
		appendRequest(form);
		const request = multipartRequest(form);

		await parseJobMultipartRequest(request, sinkFixture());

		expect(request.body?.locked).toBe(false);
	});

	it('accepts exactly ten references and one mask, but rejects another file part', async () => {
		const maximum = new FormData();
		appendRequest(maximum);
		for (let index = 0; index < 10; index += 1) appendFile(maximum, 'images', PNG_1X1, `${index}.png`);
		appendFile(maximum, 'mask', PNG_1X1, 'mask.png');
		const parsed = await parseJobMultipartRequest(multipartRequest(maximum), sinkFixture());
		expect(parsed.images).toHaveLength(10);
		expect(parsed.mask).toMatchObject({ kind: 'mask', position: 0 });

		const overflow = new FormData();
		appendRequest(overflow);
		for (let index = 0; index < 11; index += 1) appendFile(overflow, 'images', PNG_1X1, `${index}.png`);
		await expect(parseJobMultipartRequest(multipartRequest(overflow), sinkFixture())).rejects.toMatchObject({
			code: 'INVALID_REQUEST'
		});
	});

	it('rejects Content-Length above 52 MiB before invoking the sink', async () => {
		const form = new FormData();
		appendRequest(form);
		const sink = sinkFixture();

		await expect(
			parseJobMultipartRequest(
				multipartRequest(form, { 'Content-Length': String(MAX_MULTIPART_REQUEST_BYTES + 1) }),
				sink
			)
		).rejects.toMatchObject({ code: 'UPLOAD_TOO_LARGE' });
		expect(sink.write).not.toHaveBeenCalled();
	});

	it('counts a chunked encoded body and rejects actual bytes above 52 MiB', async () => {
		await expect(
			parseJobMultipartRequest(chunkedOversizedMultipartRequest(), sinkFixture())
		).rejects.toMatchObject({ code: 'UPLOAD_TOO_LARGE' });
	});

	it('rejects non-identity Content-Encoding without consuming files', async () => {
		const form = new FormData();
		appendRequest(form);
		appendFile(form, 'images', PNG_1X1, 'image.png');
		const sink = sinkFixture();
		const request = multipartRequest(form, { 'Content-Encoding': 'gzip' });

		await expect(parseJobMultipartRequest(request, sink)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
		expect(sink.write).not.toHaveBeenCalled();
	});

	it('accepts a file at 10 MiB and rejects the next byte', async () => {
		const exact = new FormData();
		appendRequest(exact);
		appendFile(exact, 'images', new Uint8Array(MAX_JOB_FILE_BYTES), 'exact.png');
		await expect(parseJobMultipartRequest(multipartRequest(exact), sinkFixture())).resolves.toMatchObject({
			images: [{ stored: { bytes: MAX_JOB_FILE_BYTES } }]
		});

		const overflow = new FormData();
		appendRequest(overflow);
		appendFile(overflow, 'images', new Uint8Array(MAX_JOB_FILE_BYTES + 1), 'overflow.png');
		await expect(parseJobMultipartRequest(multipartRequest(overflow), sinkFixture())).rejects.toMatchObject({
			code: 'UPLOAD_TOO_LARGE'
		});
	});

	it('accepts exactly 50 MiB total', async () => {
		const tenMiB = new Uint8Array(MAX_JOB_FILE_BYTES);
		const exact = new FormData();
		appendRequest(exact);
		for (let index = 0; index < 5; index += 1) appendFile(exact, 'images', tenMiB, `${index}.png`);
		await expect(parseJobMultipartRequest(multipartRequest(exact), sinkFixture())).resolves.toMatchObject({
			images: expect.any(Array)
		});
	}, 10_000);

	it('rejects one byte above the 50 MiB total and removes completed items in reverse', async () => {
		const tenMiB = new Uint8Array(MAX_JOB_FILE_BYTES);
		const overflow = new FormData();
		appendRequest(overflow);
		for (let index = 0; index < 5; index += 1) appendFile(overflow, 'images', tenMiB, `${index}.png`);
		appendFile(overflow, 'images', new Uint8Array(1), 'overflow.png');
		const sink = sinkFixture();
		await expect(parseJobMultipartRequest(multipartRequest(overflow), sink)).rejects.toMatchObject({
			code: 'UPLOAD_TOO_LARGE'
		});
		expect(sink.remove.mock.calls.map(([stored]) => stored.name)).toEqual([
			'4.png',
			'3.png',
			'2.png',
			'1.png',
			'0.png'
		]);
	}, 10_000);

	it('allows exactly 64 KiB request JSON and rejects a larger field', async () => {
		const jsonOverhead = Buffer.byteLength('{"value":""}');
		const exactObject = { value: 'a'.repeat(64 * 1024 - jsonOverhead) };
		const exact = new FormData();
		appendRequest(exact, exactObject);
		await expect(parseJobMultipartRequest(multipartRequest(exact), sinkFixture())).resolves.toMatchObject({
			request: exactObject
		});

		const overflow = new FormData();
		appendRequest(overflow, { value: `${exactObject.value}a` });
		await expect(parseJobMultipartRequest(multipartRequest(overflow), sinkFixture())).rejects.toMatchObject({
			code: 'INVALID_REQUEST'
		});
	});

	it.each([
		[
			'unknown field',
			(form: FormData) => {
				appendRequest(form);
				form.append('unexpected', 'value');
			}
		],
		[
			'duplicate request',
			(form: FormData) => {
				appendRequest(form);
				appendRequest(form);
			}
		],
		[
			'duplicate mask',
			(form: FormData) => {
				appendRequest(form);
				appendFile(form, 'mask', PNG_1X1, 'first.png');
				appendFile(form, 'mask', PNG_1X1, 'second.png');
			}
		],
		[
			'request as a file',
			(form: FormData) =>
				form.append('request', new Blob(['{}'], { type: 'application/json' }), 'request.json')
		],
		[
			'images as text',
			(form: FormData) => {
				appendRequest(form);
				form.append('images', 'not-a-file');
			}
		],
		[
			'mask as text',
			(form: FormData) => {
				appendRequest(form);
				form.append('mask', 'not-a-file');
			}
		]
	])('rejects %s', async (_name, arrange) => {
		const form = new FormData();
		arrange(form);
		await expect(parseJobMultipartRequest(multipartRequest(form), sinkFixture())).rejects.toMatchObject({
			code: 'INVALID_REQUEST'
		});
	});

	it('sanitizes both path separators and controls, caps UTF-8 names, and replaces an empty filename', async () => {
		const malicious = await parseJobMultipartRequest(
			rawFileMultipart({ filename: `../../folder\\bad\tname-${'图'.repeat(300)}.png` }),
			sinkFixture()
		);
		const name = malicious.images[0]?.originalName ?? '';
		expect(
			Array.from(name).some((character) => {
				const codePoint = character.codePointAt(0) ?? 0;
				return (
					character === '/' ||
					character === '\\' ||
					codePoint <= 0x1f ||
					(codePoint >= 0x7f && codePoint <= 0x9f)
				);
			})
		).toBe(false);
		expect(Buffer.byteLength(name, 'utf8')).toBeLessThanOrEqual(255);
		expect(name.startsWith('bad_name-')).toBe(true);

		const empty = await parseJobMultipartRequest(
			rawFileMultipart({ filename: '', mimeType: 'application/octet-stream' }),
			sinkFixture()
		);
		expect(empty.images[0]?.originalName).toBe('upload');
	});

	it('never overlaps sink writes', async () => {
		const form = new FormData();
		appendRequest(form);
		for (let index = 0; index < 3; index += 1) appendFile(form, 'images', PNG_1X1, `${index}.png`);
		let active = 0;
		let maximumActive = 0;
		const sink: JobMultipartSink<string> = {
			remove: async () => undefined,
			write: async (part) => {
				active += 1;
				maximumActive = Math.max(maximumActive, active);
				await byteLength(part.data);
				await new Promise((resolve) => setTimeout(resolve, 1));
				active -= 1;
				return part.originalName;
			}
		};

		await parseJobMultipartRequest(multipartRequest(form), sink);
		expect(maximumActive).toBe(1);
	});

	it('removes completed sink items in reverse order and hides the sink error', async () => {
		const form = new FormData();
		appendRequest(form);
		for (let index = 0; index < 3; index += 1) appendFile(form, 'images', PNG_1X1, `${index}.png`);
		const removed: string[] = [];
		let writes = 0;
		const sink: JobMultipartSink<string> = {
			remove: async (stored) => {
				removed.push(stored);
			},
			write: async (part) => {
				await byteLength(part.data);
				writes += 1;
				if (writes === 3) throw new Error('sink-path-canary');
				return part.originalName;
			}
		};

		const error = await parseJobMultipartRequest(multipartRequest(form), sink).catch((caught: unknown) => caught);
		expect(error).toMatchObject({ code: 'INTERNAL_ERROR' });
		expect(String(error)).not.toContain('sink-path-canary');
		expect(removed).toEqual(['1.png', '0.png']);
	});

	it('cancels the request body when a sink fails before consuming its file', async () => {
		const boundary = 'cancel-boundary';
		const header = Buffer.from(
			`--${boundary}\r\nContent-Disposition: form-data; name="images"; filename="image.png"\r\nContent-Type: image/png\r\n\r\n`
		);
		let sentHeader = false;
		let cancelled = false;
		const body = new ReadableStream<Uint8Array>({
			cancel() {
				cancelled = true;
			},
			pull(controller) {
				if (!sentHeader) {
					sentHeader = true;
					controller.enqueue(header);
					return;
				}
				controller.enqueue(new Uint8Array(64 * 1024));
			}
		});
		const sink: JobMultipartSink<never> = {
			remove: async () => undefined,
			write: async () => {
				throw new Error('sink-cancel-canary');
			}
		};

		const error = await parseJobMultipartRequest(
			streamRequest(body, `multipart/form-data; boundary=${boundary}`),
			sink
		).catch((caught: unknown) => caught);
		expect(error).toMatchObject({ code: 'INTERNAL_ERROR' });
		expect(String(error)).not.toContain('sink-cancel-canary');
		expect(cancelled).toBe(true);
	});

	it('maps malformed multipart and body-stream errors without exposing parser messages', async () => {
		const malformed = new Request(JOBS_URL, {
			body: Buffer.from('not multipart'),
			headers: { 'Content-Type': 'multipart/form-data; boundary=missing' },
			method: 'POST'
		});
		const malformedError = await parseJobMultipartRequest(malformed, sinkFixture()).catch(
			(caught: unknown) => caught
		);
		expect(malformedError).toMatchObject({ code: 'INVALID_REQUEST' });

		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.error(new Error('body-stream-canary'));
			}
		});
		const streamError = await parseJobMultipartRequest(
			streamRequest(body, 'multipart/form-data; boundary=stream-error'),
			sinkFixture()
		).catch((caught: unknown) => caught);
		expect(streamError).toMatchObject({ code: 'INVALID_REQUEST' });
		expect(String(streamError)).not.toContain('body-stream-canary');
	});
});
