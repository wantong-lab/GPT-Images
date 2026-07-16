import * as z from 'zod';
import { containsSensitiveText } from '../security/sensitive-text';

const MAX_MODEL_ID_LENGTH = 255;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,254}$/;

function uniqueValues(values: readonly unknown[]): boolean {
	return new Set(values).size === values.length;
}

const boundedOutputCountSchema = z
	.strictObject({
		default: z.number().int().min(1).max(10),
		max: z.number().int().min(1).max(10),
		min: z.number().int().min(1).max(10)
	})
	.refine((value) => value.min <= value.default && value.default <= value.max);

const compressionSchema = z
	.strictObject({
		default: z.number().int().min(0).max(100),
		max: z.number().int().min(0).max(100),
		min: z.number().int().min(0).max(100),
		step: z.number().int().min(1).max(100)
	})
	.refine(
		(value) =>
			value.min <= value.default &&
			value.default <= value.max &&
			(value.default - value.min) % value.step === 0 &&
			(value.max - value.min) % value.step === 0
	);

const sizeSchema = z.string().refine((value) => {
	if (value === 'auto') return true;
	const match = /^(\d{2,4})x(\d{2,4})$/.exec(value);
	if (!match) return false;
	const width = Number(match[1]);
	const height = Number(match[2]);
	return width <= 8192 && height <= 8192 && width * height <= 25_000_000;
});

const modelCapabilitiesV1Schema = z
	.strictObject({
		background: z
			.array(z.enum(['auto', 'opaque', 'transparent']))
			.min(1)
			.max(3)
			.refine(uniqueValues)
			.optional(),
		input_fidelity: z
			.array(z.enum(['high', 'low']))
			.min(1)
			.max(2)
			.refine(uniqueValues)
			.optional(),
		max_reference_images: z.number().int().min(0).max(10),
		modes: z
			.array(z.enum(['edit', 'generation']))
			.min(1)
			.max(2)
			.refine(uniqueValues),
		moderation: z
			.array(z.enum(['auto', 'low']))
			.min(1)
			.max(2)
			.refine(uniqueValues)
			.optional(),
		n: boundedOutputCountSchema,
		output_compression: compressionSchema.optional(),
		output_format: z
			.array(z.enum(['jpeg', 'png', 'webp']))
			.min(1)
			.max(3)
			.refine(uniqueValues)
			.optional(),
		quality: z
			.array(z.enum(['auto', 'hd', 'high', 'low', 'medium', 'standard']))
			.min(1)
			.max(6)
			.refine(uniqueValues)
			.optional(),
		schema_version: z.literal(1),
		size: z.array(sizeSchema).min(1).max(32).refine(uniqueValues).optional(),
		supports_mask: z.boolean()
	})
	.superRefine((value, context) => {
		const supportsEdits = value.modes.includes('edit');
		if (!supportsEdits && (value.max_reference_images !== 0 || value.supports_mask)) {
			context.addIssue({ code: 'custom', message: 'edit-only capabilities require edit mode' });
		}
		if (value.supports_mask && value.max_reference_images === 0) {
			context.addIssue({ code: 'custom', message: 'mask support requires reference images' });
		}
	});

export const modelIdSchema = z
	.string()
	.min(1)
	.max(MAX_MODEL_ID_LENGTH)
	.regex(MODEL_ID)
	.refine((value) => !containsSensitiveText(value));
export const modelCapabilitiesSchema = modelCapabilitiesV1Schema;

export type ModelCapabilities = z.infer<typeof modelCapabilitiesSchema>;

export interface ModelCapability {
	capabilities: ModelCapabilities;
	displayName: string;
	modelId: string;
	reservationBytesPerOutput: number;
}
