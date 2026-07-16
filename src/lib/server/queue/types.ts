import * as z from 'zod';

import { IMAGE_GENERATION_PAYLOAD_VERSION } from './constants';

/** The Redis payload intentionally contains no user, token, model, prompt or credential. */
export const imageGenerationJobPayloadSchema = z
	.object({
		version: z.literal(IMAGE_GENERATION_PAYLOAD_VERSION),
		jobId: z.uuid()
	})
	.strict();

export const IMAGE_GENERATION_JOB_PAYLOAD_SCHEMA = imageGenerationJobPayloadSchema;

export type ImageGenerationJobPayload = z.infer<typeof imageGenerationJobPayloadSchema>;
export type ImageGenerationJobPayloadV1 = ImageGenerationJobPayload;

export function createImageGenerationJobPayload(jobId: string): ImageGenerationJobPayload {
	return imageGenerationJobPayloadSchema.parse({
		version: IMAGE_GENERATION_PAYLOAD_VERSION,
		jobId
	});
}

export function parseImageGenerationJobPayload(value: unknown): ImageGenerationJobPayload {
	return imageGenerationJobPayloadSchema.parse(value);
}
