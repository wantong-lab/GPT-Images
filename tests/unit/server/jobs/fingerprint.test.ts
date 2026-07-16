import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
	createSubmissionFingerprint,
	type SubmissionFingerprintFile,
	type SubmissionFingerprintInput
} from '$lib/server/jobs/fingerprint';
import type { JobSubmissionRequest } from '$lib/server/jobs/submission-schema';

const request: JobSubmissionRequest = {
	background: 'opaque',
	input_fidelity: 'high',
	model: 'gpt-image-1',
	moderation: 'auto',
	n: 1,
	output_compression: 80,
	output_format: 'png',
	prompt: 'render a product',
	quality: 'high',
	size: '1024x1024',
	token_id: 42
};

function file(bytes: number[], filename = 'reference.png', mimeType = 'image/png'): SubmissionFingerprintFile {
	return { bytes: Uint8Array.from(bytes), filename, mimeType };
}

function digestedFile(
	bytes: number[],
	filename = 'reference.png',
	mimeType = 'image/png'
): SubmissionFingerprintFile {
	return {
		filename,
		mimeType,
		sha256: createHash('sha256').update(Uint8Array.from(bytes)).digest()
	};
}

function input(overrides: Partial<SubmissionFingerprintInput> = {}): SubmissionFingerprintInput {
	return {
		images: [file([1, 2, 3]), file([4, 5, 6])],
		request,
		...overrides
	};
}

function hex(value: Buffer): string {
	return value.toString('hex');
}

describe('canonical submission fingerprint', () => {
	it('returns a deterministic 32-byte SHA-256 digest with a stable golden value', () => {
		const first = createSubmissionFingerprint(input());
		const second = createSubmissionFingerprint(input());

		expect(first).toHaveLength(32);
		expect(second).toEqual(first);
		expect(hex(first)).toBe('7c868e2646640c60fc6bb1e54b07d874e43e78f3fc08599e503578aaa1d5d8c8');
	});

	it('is insensitive to request object key order, filename and declared MIME', () => {
		const reorderedRequest = {
			token_id: 42,
			size: '1024x1024',
			quality: 'high',
			prompt: 'render a product',
			output_format: 'png',
			output_compression: 80,
			n: 1,
			moderation: 'auto',
			model: 'gpt-image-1',
			input_fidelity: 'high',
			background: 'opaque'
		} as JobSubmissionRequest;
		const renamed = [
			file([1, 2, 3], '../../renamed.webp', 'application/octet-stream'),
			file([4, 5, 6], 'other.jpg', 'image/jpeg')
		];

		expect(createSubmissionFingerprint(input({ images: renamed, request: reorderedRequest }))).toEqual(
			createSubmissionFingerprint(input())
		);
	});

	it('produces the same task fingerprint from bytes or a server-computed SHA-256', () => {
		const fromBytes = createSubmissionFingerprint(input());
		const fromDigests = createSubmissionFingerprint(
			input({ images: [digestedFile([1, 2, 3]), digestedFile([4, 5, 6])] })
		);

		expect(fromDigests).toEqual(fromBytes);
	});

	it('changes when reference image order, bytes, or mask bytes change', () => {
		const baseline = createSubmissionFingerprint(input());
		const reversed = createSubmissionFingerprint(
			input({ images: [file([4, 5, 6]), file([1, 2, 3])] })
		);
		const changedBytes = createSubmissionFingerprint(
			input({ images: [file([1, 2, 4]), file([4, 5, 6])] })
		);
		const firstMask = createSubmissionFingerprint(input({ mask: file([7, 8, 9]) }));
		const secondMask = createSubmissionFingerprint(input({ mask: file([7, 8, 10]) }));

		expect(reversed).not.toEqual(baseline);
		expect(changedBytes).not.toEqual(baseline);
		expect(firstMask).not.toEqual(baseline);
		expect(secondMask).not.toEqual(firstMask);
	});

	it.each([
		['token_id', 43],
		['prompt', 'render another product'],
		['model', 'gpt-image-2'],
		['n', 2],
		['quality', 'low'],
		['size', 'auto'],
		['output_format', 'webp'],
		['output_compression', 90],
		['background', 'transparent'],
		['moderation', 'low'],
		['input_fidelity', 'low']
	] as const)('changes when request parameter %s changes', (field, value) => {
		const changed = { ...request, [field]: value } as JobSubmissionRequest;
		expect(createSubmissionFingerprint(input({ request: changed }))).not.toEqual(
			createSubmissionFingerprint(input())
		);
	});

	it('distinguishes an omitted optional field from a supplied field', () => {
		const withoutBackground = { ...request };
		delete withoutBackground.background;
		expect(createSubmissionFingerprint(input({ request: withoutBackground }))).not.toEqual(
			createSubmissionFingerprint(input())
		);
	});

	it('fails closed for unvalidated requests and invalid media inputs', () => {
		expect(() =>
			createSubmissionFingerprint(
				input({ request: { ...request, unknown: 'value' } as JobSubmissionRequest })
			)
		).toThrow();
		expect(() => createSubmissionFingerprint(input({ images: [] }))).not.toThrow();
		expect(() => createSubmissionFingerprint(input({ images: Array.from({ length: 11 }, () => file([1])) }))).toThrow();
		expect(() =>
			createSubmissionFingerprint(input({ images: [{ bytes: 'not-bytes' } as unknown as SubmissionFingerprintFile] }))
		).toThrow();
		for (const length of [31, 33]) {
			expect(() =>
				createSubmissionFingerprint(
					input({ images: [{ sha256: Buffer.alloc(length) } as unknown as SubmissionFingerprintFile] })
				)
			).toThrow();
		}
		expect(() =>
			createSubmissionFingerprint(
				input({
					images: [
						{
							bytes: Uint8Array.from([1, 2, 3]),
							sha256: createHash('sha256').update(Uint8Array.from([1, 2, 3])).digest()
						} as unknown as SubmissionFingerprintFile
					]
				})
			)
		).toThrow();
		expect(() =>
			createSubmissionFingerprint(input({ images: [{} as unknown as SubmissionFingerprintFile] }))
		).toThrow();
	});
});
