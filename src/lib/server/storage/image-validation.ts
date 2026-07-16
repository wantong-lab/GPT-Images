import { fileTypeFromBuffer } from 'file-type';
import sharp from 'sharp';
import { StorageError } from './errors';
import { type StorageExtension } from './keys';

export const MAX_UPLOAD_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_OUTPUT_IMAGE_BYTES = 100 * 1024 * 1024;
/** Compatibility alias for the documented upload limit. */
export const MAX_IMAGE_BYTES = MAX_UPLOAD_IMAGE_BYTES;
export const MAX_IMAGE_PIXELS = 25_000_000;

export type ImageInputKind = 'reference' | 'mask' | 'output';

export interface ValidatedImage {
	readonly extension: StorageExtension;
	readonly mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
	readonly sizeBytes: number;
	readonly width: number;
	readonly height: number;
	readonly animated: false;
}

const MIME_BY_EXTENSION: Record<string, ValidatedImage['mimeType']> = {
	jpeg: 'image/jpeg',
	jpg: 'image/jpeg',
	png: 'image/png',
	webp: 'image/webp'
};

const allowedExtensions: Record<ImageInputKind, ReadonlySet<string>> = {
	reference: new Set(['png', 'jpg', 'jpeg', 'webp']),
	mask: new Set(['png']),
	output: new Set(['png', 'jpg', 'jpeg', 'webp'])
};

export function maximumImageBytes(kind: ImageInputKind): number {
	return kind === 'output' ? MAX_OUTPUT_IMAGE_BYTES : MAX_UPLOAD_IMAGE_BYTES;
}

/** Validate untrusted image bytes using magic bytes and libvips metadata. */
export async function validateImageBuffer(
	data: Uint8Array,
	kind: ImageInputKind = 'reference'
): Promise<ValidatedImage> {
	if (!(data instanceof Uint8Array)) {
		throw new StorageError('STORAGE_INVALID_IMAGE', 'Image input must be binary data.');
	}
	if (data.byteLength === 0) {
		throw new StorageError('STORAGE_INVALID_IMAGE', 'Image file is empty.');
	}
	if (data.byteLength > maximumImageBytes(kind)) {
		throw new StorageError('STORAGE_IMAGE_TOO_LARGE', 'Image file exceeds the size limit.');
	}

	const detected = await fileTypeFromBuffer(data);
	if (!detected || !allowedExtensions[kind].has(detected.ext)) {
		throw new StorageError('STORAGE_INVALID_IMAGE', 'Unsupported or invalid image format.');
	}
	const mimeType = MIME_BY_EXTENSION[detected.ext];
	if (!mimeType || detected.mime !== mimeType) {
		throw new StorageError('STORAGE_INVALID_IMAGE', 'Unsupported image format.');
	}

	let metadata;
	let image;
	try {
		image = sharp(data, {
			failOn: 'error',
			// Header inspection happens before the explicit dimensions check.
			limitInputPixels: false,
			// Two pages are enough to detect animation without decoding an
			// attacker-controlled number of frames.
			animated: true,
			pages: 2
		});
		metadata = await image.metadata();
	} catch (error) {
		throw new StorageError('STORAGE_INVALID_IMAGE', 'Image data could not be decoded.', error as Error);
	}
	if (!metadata.format || MIME_BY_EXTENSION[metadata.format] !== mimeType) {
		throw new StorageError('STORAGE_INVALID_IMAGE', 'Image format checks did not agree.');
	}
	if (!metadata.width || !metadata.height || metadata.width * metadata.height > MAX_IMAGE_PIXELS) {
		throw new StorageError('STORAGE_IMAGE_DIMENSIONS', 'Image dimensions exceed the limit.');
	}
	if ((metadata.pages ?? 1) > 1) {
		throw new StorageError('STORAGE_ANIMATED_IMAGE', 'Animated images are not supported.');
	}

	try {
		// metadata() only reads headers. Pixel-derived statistics force libvips
		// to decode the complete image and reject truncated/corrupt payloads.
		await image.stats();
	} catch (error) {
		throw new StorageError('STORAGE_INVALID_IMAGE', 'Image data could not be decoded.', error as Error);
	}

	return {
		extension: detected.ext as StorageExtension,
		mimeType,
		sizeBytes: data.byteLength,
		width: metadata.width,
		height: metadata.height,
		animated: false
	};
}
