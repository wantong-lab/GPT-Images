import { createHash } from 'node:crypto';

import { jobSubmissionRequestSchema, type JobSubmissionRequest } from './submission-schema';

const FINGERPRINT_DOMAIN = 'gpt-images:job-submission:v1\n';

interface SubmissionFingerprintFileMetadata {
	filename?: string;
	mimeType?: string;
}

export type SubmissionFingerprintFile = SubmissionFingerprintFileMetadata &
	(
		| { bytes: Uint8Array; sha256?: never }
		| { bytes?: never; sha256: Uint8Array }
	);

export interface SubmissionFingerprintInput {
	images: readonly SubmissionFingerprintFile[];
	mask?: SubmissionFingerprintFile;
	request: JobSubmissionRequest;
}

function imageDigest(file: SubmissionFingerprintFile): string {
	if (!file || typeof file !== 'object') {
		throw new TypeError('Invalid submission fingerprint media');
	}
	const hasBytes = Object.prototype.hasOwnProperty.call(file, 'bytes');
	const hasSha256 = Object.prototype.hasOwnProperty.call(file, 'sha256');
	if (hasBytes === hasSha256) throw new TypeError('Invalid submission fingerprint media');

	if (hasBytes) {
		if (!(file.bytes instanceof Uint8Array)) {
			throw new TypeError('Invalid submission fingerprint media');
		}
		return createHash('sha256').update(file.bytes).digest('hex');
	}
	if (!(file.sha256 instanceof Uint8Array) || file.sha256.byteLength !== 32) {
		throw new TypeError('Invalid submission fingerprint media');
	}
	return Buffer.from(file.sha256).toString('hex');
}

function canonicalRequest(requestInput: JobSubmissionRequest): Record<string, string | number> {
	const request = jobSubmissionRequestSchema.parse(requestInput);
	return {
		token_id: request.token_id,
		prompt: request.prompt,
		model: request.model,
		n: request.n,
		...(request.quality === undefined ? {} : { quality: request.quality }),
		...(request.size === undefined ? {} : { size: request.size }),
		...(request.output_format === undefined ? {} : { output_format: request.output_format }),
		...(request.output_compression === undefined
			? {}
			: { output_compression: request.output_compression }),
		...(request.background === undefined ? {} : { background: request.background }),
		...(request.moderation === undefined ? {} : { moderation: request.moderation }),
		...(request.input_fidelity === undefined ? {} : { input_fidelity: request.input_fidelity })
	};
}

export function createSubmissionFingerprint(input: SubmissionFingerprintInput): Buffer {
	if (!input || !Array.isArray(input.images) || input.images.length > 10) {
		throw new TypeError('Invalid submission fingerprint input');
	}
	const payload = {
		schema_version: 1,
		request: canonicalRequest(input.request),
		images: input.images.map(imageDigest),
		mask: input.mask === undefined ? null : imageDigest(input.mask)
	};
	return createHash('sha256').update(FINGERPRINT_DOMAIN).update(JSON.stringify(payload)).digest();
}
