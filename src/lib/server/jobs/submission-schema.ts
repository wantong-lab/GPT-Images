import * as z from 'zod';

import { isImageSizeAllowedByPolicy } from '$lib/image-size';
import { AppError } from '../errors';
import { containsSensitiveText } from '../security/sensitive-text';
import {
	modelCapabilitiesSchema,
	modelIdSchema,
	type ModelCapabilities
} from '../token/model-capabilities';

export const MAX_JOB_REQUEST_JSON_CHARACTERS = 65_536;
export const MAX_JOB_PROMPT_CHARACTERS = 32_000;
export const MAX_JOB_OUTPUTS = 10;
export const MAX_JOB_REFERENCE_IMAGES = 10;

const sizeSchema = z.string().refine((value) => {
	if (value === 'auto') return true;
	const match = /^(\d{2,4})x(\d{2,4})$/.exec(value);
	if (!match) return false;
	const width = Number(match[1]);
	const height = Number(match[2]);
	return width <= 8192 && height <= 8192 && width * height <= 25_000_000;
});

const promptSchema = z
	.string()
	.min(1)
	.max(MAX_JOB_PROMPT_CHARACTERS)
	.refine((value) => value.trim().length > 0)
	.refine((value) => !value.includes('\0'))
	.refine((value) => !containsSensitiveText(value));

export const jobSubmissionRequestSchema = z.strictObject({
	token_id: z.number().int().safe().positive(),
	prompt: promptSchema,
	model: modelIdSchema,
	n: z.number().int().min(1).max(MAX_JOB_OUTPUTS),
	quality: z.enum(['auto', 'hd', 'high', 'low', 'medium', 'standard']).optional(),
	size: sizeSchema.optional(),
	output_format: z.enum(['jpeg', 'png', 'webp']).optional(),
	output_compression: z.number().int().min(0).max(100).optional(),
	background: z.enum(['auto', 'opaque', 'transparent']).optional(),
	moderation: z.enum(['auto', 'low']).optional(),
	input_fidelity: z.enum(['high', 'low']).optional()
});

export type JobSubmissionRequest = z.infer<typeof jobSubmissionRequestSchema>;
export type SubmissionMode = 'generation' | 'edit';

export interface SubmissionCapabilityContext {
	capabilities: ModelCapabilities;
	hasMask: boolean;
	maxOutputsPerJob: number;
	referenceImageCount: number;
}

type CapabilityField =
	| 'background'
	| 'images'
	| 'input_fidelity'
	| 'mask'
	| 'moderation'
	| 'n'
	| 'output_compression'
	| 'output_format'
	| 'quality'
	| 'size';

const CAPABILITY_FIELD_ORDER: readonly CapabilityField[] = [
	'images',
	'mask',
	'n',
	'quality',
	'size',
	'output_format',
	'output_compression',
	'background',
	'moderation',
	'input_fidelity'
];

function invalidCombination(fields: Iterable<CapabilityField>): AppError {
	const selected = new Set(fields);
	return new AppError('INVALID_PARAMETER_COMBINATION', '所选参数组合不受支持。', 422, {
		fields: CAPABILITY_FIELD_ORDER.filter((field) => selected.has(field))
	});
}

function validContext(context: SubmissionCapabilityContext): ModelCapabilities {
	if (
		!Number.isSafeInteger(context.maxOutputsPerJob) ||
		context.maxOutputsPerJob < 1 ||
		!Number.isSafeInteger(context.referenceImageCount) ||
		context.referenceImageCount < 0 ||
		context.referenceImageCount > MAX_JOB_REFERENCE_IMAGES ||
		typeof context.hasMask !== 'boolean'
	) {
		throw new Error('Invalid submission capability context');
	}
	const capabilities = modelCapabilitiesSchema.safeParse(context.capabilities);
	if (!capabilities.success) throw new Error('Invalid submission capability context');
	return capabilities.data;
}

export function parseJobSubmissionRequestJson(source: string): JobSubmissionRequest {
	if (typeof source !== 'string' || source.length === 0 || source.length > MAX_JOB_REQUEST_JSON_CHARACTERS) {
		throw new Error('Invalid job submission request JSON');
	}
	return jobSubmissionRequestSchema.parse(JSON.parse(source) as unknown);
}

export function validateSubmissionAgainstCapabilities(
	requestInput: JobSubmissionRequest,
	context: SubmissionCapabilityContext
): SubmissionMode {
	const request = jobSubmissionRequestSchema.parse(requestInput);
	const capabilities = validContext(context);

	if (context.hasMask && context.referenceImageCount === 0) {
		throw invalidCombination(['images', 'mask']);
	}

	const mode: SubmissionMode = context.referenceImageCount === 0 ? 'generation' : 'edit';
	const invalid = new Set<CapabilityField>();
	if (!capabilities.modes.includes(mode)) invalid.add('images');
	if (context.referenceImageCount > capabilities.max_reference_images) invalid.add('images');
	if (context.hasMask && !capabilities.supports_mask) invalid.add('mask');
	if (
		request.n < capabilities.n.min ||
		request.n > capabilities.n.max ||
		request.n > context.maxOutputsPerJob
	) {
		invalid.add('n');
	}

	if (request.quality !== undefined && !capabilities.quality?.includes(request.quality)) {
		invalid.add('quality');
	}
	if (
		request.size !== undefined &&
		!capabilities.size?.includes(request.size) &&
		(capabilities.schema_version !== 2 ||
			!isImageSizeAllowedByPolicy(request.size, capabilities.size_policy))
	) {
		invalid.add('size');
	}
	if (
		request.output_format !== undefined &&
		!capabilities.output_format?.includes(request.output_format)
	) {
		invalid.add('output_format');
	}
	if (request.output_compression !== undefined) {
		const compression = capabilities.output_compression;
		if (
			!compression ||
			request.output_compression < compression.min ||
			request.output_compression > compression.max ||
			(request.output_compression - compression.min) % compression.step !== 0
		) {
			invalid.add('output_compression');
		}
	}
	if (request.background !== undefined && !capabilities.background?.includes(request.background)) {
		invalid.add('background');
	}
	if (request.background === 'transparent' && request.output_format === 'jpeg') {
		invalid.add('output_format');
		invalid.add('background');
	}
	if (
		request.output_compression !== undefined &&
		request.output_format !== 'jpeg' &&
		request.output_format !== 'webp'
	) {
		invalid.add('output_format');
		invalid.add('output_compression');
	}
	if (request.moderation !== undefined && !capabilities.moderation?.includes(request.moderation)) {
		invalid.add('moderation');
	}
	if (
		request.input_fidelity !== undefined &&
		(mode !== 'edit' || !capabilities.input_fidelity?.includes(request.input_fidelity))
	) {
		invalid.add('input_fidelity');
	}

	if (invalid.size > 0) throw invalidCombination(invalid);
	return mode;
}
