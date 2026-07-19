import * as z from 'zod';
import {
	IMAGE_ASPECT_RATIO_IDS,
	RESOLUTION_TIER_IDS,
	isImageSizeAllowedByPolicy,
	parseConcreteImageSize,
	resolutionTierTargetPixels,
	resolveResolutionSize,
	type ArbitraryImageSizePolicy
} from '$lib/image-size';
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

const arbitraryImageSizePolicySchema = z
	.strictObject({
		default_size: sizeSchema.refine((value) => value !== 'auto'),
		max_aspect_ratio: z.number().positive().max(10),
		max_height: z.number().int().positive().max(8192),
		max_pixels: z.number().int().positive().max(25_000_000),
		max_width: z.number().int().positive().max(8192),
		min_aspect_ratio: z.number().positive().max(10),
		min_height: z.number().int().positive().max(8192),
		min_pixels: z.number().int().positive().max(25_000_000),
		min_width: z.number().int().positive().max(8192),
		mode: z.literal('arbitrary'),
		preset_ratios: z
			.array(z.enum(IMAGE_ASPECT_RATIO_IDS))
			.min(1)
			.max(IMAGE_ASPECT_RATIO_IDS.length)
			.refine(uniqueValues),
		resolution_tiers: z
			.array(z.enum(RESOLUTION_TIER_IDS))
			.min(1)
			.max(RESOLUTION_TIER_IDS.length)
			.refine(uniqueValues),
		step: z.number().int().positive().max(1024)
	})
	.superRefine((value, context) => {
		if (
			value.min_width > value.max_width ||
			value.min_height > value.max_height ||
			value.min_pixels > value.max_pixels ||
			value.min_aspect_ratio > value.max_aspect_ratio
		) {
			context.addIssue({ code: 'custom', message: 'arbitrary size bounds are inverted' });
			return;
		}
		if (
			value.min_width % value.step !== 0 ||
			value.max_width % value.step !== 0 ||
			value.min_height % value.step !== 0 ||
			value.max_height % value.step !== 0
		) {
			context.addIssue({ code: 'custom', message: 'arbitrary size bounds must align to step' });
		}
		const policy = value as ArbitraryImageSizePolicy;
		if (!isImageSizeAllowedByPolicy(value.default_size, policy)) {
			context.addIssue({ code: 'custom', message: 'default size violates arbitrary size policy' });
		}
		const concreteRatios = value.preset_ratios.filter((ratio) => ratio !== 'auto');
		if (concreteRatios.length === 0) {
			context.addIssue({ code: 'custom', message: 'resolution tiers require a concrete preset ratio' });
		}
		const tierOrder = value.resolution_tiers.map((tier) => RESOLUTION_TIER_IDS.indexOf(tier));
		if (tierOrder.some((order, index) => index > 0 && order <= tierOrder[index - 1]!)) {
			context.addIssue({ code: 'custom', message: 'resolution tiers must be ordered from low to high' });
		}
		for (const tier of value.resolution_tiers) {
			if (resolutionTierTargetPixels(tier) > value.max_pixels) {
				context.addIssue({ code: 'custom', message: `resolution tier ${tier} exceeds policy pixel budget` });
			}
		}
		for (const ratio of concreteRatios) {
			let previousPixels = 0;
			for (const tier of value.resolution_tiers) {
				const resolved = resolveResolutionSize(tier, ratio, policy);
				const parsed = resolved ? parseConcreteImageSize(resolved) : null;
				if (!parsed) {
					context.addIssue({ code: 'custom', message: `resolution preset ${tier}/${ratio} is unavailable` });
					continue;
				}
				const pixels = parsed.width * parsed.height;
				if (pixels <= previousPixels) {
					context.addIssue({ code: 'custom', message: `resolution preset ${tier}/${ratio} does not increase` });
				}
				previousPixels = pixels;
			}
		}
	});

const modelCapabilityFields = {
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
	size: z.array(sizeSchema).min(1).max(32).refine(uniqueValues).optional(),
	supports_mask: z.boolean()
} as const;

const modelCapabilitiesV1Schema = z.strictObject({
	...modelCapabilityFields,
	schema_version: z.literal(1)
});

const modelCapabilitiesV2Schema = z.strictObject({
	...modelCapabilityFields,
	schema_version: z.literal(2),
	size_policy: arbitraryImageSizePolicySchema
});

const versionedModelCapabilitiesSchema = z.discriminatedUnion('schema_version', [
	modelCapabilitiesV1Schema,
	modelCapabilitiesV2Schema
]);

const validatedModelCapabilitiesSchema = versionedModelCapabilitiesSchema.superRefine(
	(value, context) => {
		const supportsEdits = value.modes.includes('edit');
		if (!supportsEdits && (value.max_reference_images !== 0 || value.supports_mask)) {
			context.addIssue({ code: 'custom', message: 'edit-only capabilities require edit mode' });
		}
		if (value.supports_mask && value.max_reference_images === 0) {
			context.addIssue({ code: 'custom', message: 'mask support requires reference images' });
		}
	}
);

export const modelIdSchema = z
	.string()
	.min(1)
	.max(MAX_MODEL_ID_LENGTH)
	.regex(MODEL_ID)
	.refine((value) => !containsSensitiveText(value));
export const modelCapabilitiesSchema = validatedModelCapabilitiesSchema;

export type ModelCapabilities = z.infer<typeof modelCapabilitiesSchema>;

export interface ModelCapability {
	capabilities: ModelCapabilities;
	displayName: string;
	modelId: string;
	reservationBytesPerOutput: number;
}
