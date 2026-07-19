export const RESOLUTION_TIER_IDS = ['1k', '2k', '4k'] as const;
export type ResolutionTierId = (typeof RESOLUTION_TIER_IDS)[number];

export const IMAGE_ASPECT_RATIO_IDS = [
	'auto',
	'1:1',
	'3:4',
	'4:3',
	'3:2',
	'2:3',
	'9:16',
	'16:9',
	'4:7'
] as const;
export type ImageAspectRatioId = (typeof IMAGE_ASPECT_RATIO_IDS)[number];

export interface ArbitraryImageSizePolicy {
	default_size: string;
	max_aspect_ratio: number;
	max_height: number;
	max_pixels: number;
	max_width: number;
	min_aspect_ratio: number;
	min_height: number;
	min_pixels: number;
	min_width: number;
	mode: 'arbitrary';
	preset_ratios: ImageAspectRatioId[];
	resolution_tiers: ResolutionTierId[];
	step: number;
}

export interface ConcreteImageSize {
	height: number;
	width: number;
}

const IMAGE_SIZE_PROMPT_LINE = /^图片尺寸\d+:\d+，像素 \d{2,4}x\d{2,4}$/;

const RESOLUTION_TIER_TARGET_PIXELS: Readonly<Record<ResolutionTierId, number>> = {
	'1k': 1_048_576,
	'2k': 3_686_400,
	'4k': 8_294_400
};

const IMAGE_ASPECT_RATIOS: Readonly<
	Record<Exclude<ImageAspectRatioId, 'auto'>, { height: number; width: number }>
> = {
	'1:1': { height: 1, width: 1 },
	'3:4': { height: 4, width: 3 },
	'4:3': { height: 3, width: 4 },
	'3:2': { height: 2, width: 3 },
	'2:3': { height: 3, width: 2 },
	'9:16': { height: 16, width: 9 },
	'16:9': { height: 9, width: 16 },
	'4:7': { height: 7, width: 4 }
};

const OFFICIAL_REFERENCE_SIZES: Partial<
	Record<ResolutionTierId, Partial<Record<Exclude<ImageAspectRatioId, 'auto'>, string>>>
> = {
	'1k': { '1:1': '1024x1024' },
	'2k': { '1:1': '1920x1920', '9:16': '1440x2560', '16:9': '2560x1440' },
	'4k': { '1:1': '2880x2880', '9:16': '2144x3824', '16:9': '3824x2144' }
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value);
}

function isResolutionTierId(value: unknown): value is ResolutionTierId {
	return typeof value === 'string' && RESOLUTION_TIER_IDS.includes(value as ResolutionTierId);
}

function isAspectRatioId(value: unknown): value is ImageAspectRatioId {
	return typeof value === 'string' && IMAGE_ASPECT_RATIO_IDS.includes(value as ImageAspectRatioId);
}

export function parseConcreteImageSize(value: string): ConcreteImageSize | null {
	const match = /^(\d{2,4})x(\d{2,4})$/.exec(value);
	if (!match) return null;
	return { height: Number(match[2]), width: Number(match[1]) };
}

function greatestCommonDivisor(left: number, right: number): number {
	let first = Math.abs(left);
	let second = Math.abs(right);
	while (second > 0) [first, second] = [second, first % second];
	return first || 1;
}

function imageAspectRatioLabel(width: number, height: number): string {
	const actualRatio = width / height;
	let closestPreset: { label: string; score: number } | null = null;
	for (const [label, dimensions] of Object.entries(IMAGE_ASPECT_RATIOS)) {
		const presetRatio = dimensions.width / dimensions.height;
		const score = Math.abs(Math.log(actualRatio / presetRatio));
		if (!closestPreset || score < closestPreset.score) closestPreset = { label, score };
	}
	if (closestPreset && closestPreset.score <= 0.01) return closestPreset.label;
	const divisor = greatestCommonDivisor(width, height);
	return `${width / divisor}:${height / divisor}`;
}

export function imageSizePromptLine(value: string): string | null {
	const parsed = parseConcreteImageSize(value);
	if (!parsed) return null;
	return `图片尺寸${imageAspectRatioLabel(parsed.width, parsed.height)}，像素 ${parsed.width}x${parsed.height}`;
}

export function applyImageSizeToPrompt(
	prompt: string,
	value: string,
	policy: ArbitraryImageSizePolicy
): string {
	if (!isImageSizeAllowedByPolicy(value, policy)) return prompt;
	const line = imageSizePromptLine(value);
	if (!line) return prompt;
	const promptWithoutPreviousSize = prompt
		.split(/\r?\n/)
		.filter((candidate) => !IMAGE_SIZE_PROMPT_LINE.test(candidate.trim()))
		.join('\n')
		.trimEnd();
	return promptWithoutPreviousSize ? `${promptWithoutPreviousSize}\n${line}` : line;
}

export function isImageSizeAllowedByPolicy(
	value: string,
	policy: ArbitraryImageSizePolicy
): boolean {
	const parsed = parseConcreteImageSize(value);
	if (!parsed) return false;
	const { height, width } = parsed;
	const pixels = width * height;
	const ratio = width / height;
	return (
		Number.isSafeInteger(width) &&
		Number.isSafeInteger(height) &&
		width >= policy.min_width &&
		width <= policy.max_width &&
		height >= policy.min_height &&
		height <= policy.max_height &&
		width % policy.step === 0 &&
		height % policy.step === 0 &&
		pixels >= policy.min_pixels &&
		pixels <= policy.max_pixels &&
		ratio >= policy.min_aspect_ratio &&
		ratio <= policy.max_aspect_ratio
	);
}

export function isArbitraryImageSizePolicy(value: unknown): value is ArbitraryImageSizePolicy {
	if (!isRecord(value) || value.mode !== 'arbitrary') return false;
	const numericFields = [
		'max_aspect_ratio',
		'max_height',
		'max_pixels',
		'max_width',
		'min_aspect_ratio',
		'min_height',
		'min_pixels',
		'min_width',
		'step'
	] as const;
	if (!numericFields.every((field) => isFiniteNumber(value[field]))) return false;
	if (typeof value.default_size !== 'string') return false;
	if (!Array.isArray(value.resolution_tiers) || !value.resolution_tiers.every(isResolutionTierId)) {
		return false;
	}
	if (!Array.isArray(value.preset_ratios) || !value.preset_ratios.every(isAspectRatioId)) {
		return false;
	}
	return isImageSizeAllowedByPolicy(value.default_size, value as unknown as ArbitraryImageSizePolicy);
}

export function resolutionTierTargetPixels(tier: ResolutionTierId): number {
	return RESOLUTION_TIER_TARGET_PIXELS[tier];
}

export function resolveResolutionSize(
	tier: ResolutionTierId,
	ratioId: Exclude<ImageAspectRatioId, 'auto'>,
	policy: ArbitraryImageSizePolicy
): string | null {
	const targetPixels = Math.min(RESOLUTION_TIER_TARGET_PIXELS[tier], policy.max_pixels);
	const reference = OFFICIAL_REFERENCE_SIZES[tier]?.[ratioId];
	const referenceSize = reference ? parseConcreteImageSize(reference) : null;
	if (
		reference &&
		referenceSize &&
		isImageSizeAllowedByPolicy(reference, policy) &&
		referenceSize.width * referenceSize.height <= targetPixels
	) {
		return reference;
	}

	const desired = IMAGE_ASPECT_RATIOS[ratioId];
	const desiredRatio = desired.width / desired.height;
	const firstWidth = Math.ceil(policy.min_width / policy.step) * policy.step;
	const lastWidth = Math.floor(policy.max_width / policy.step) * policy.step;
	let best:
		| { height: number; pixels: number; score: number; width: number }
		| undefined;

	for (let width = firstWidth; width <= lastWidth; width += policy.step) {
		const idealHeight = width / desiredRatio;
		const candidateHeights = new Set([
			Math.floor(idealHeight / policy.step) * policy.step,
			Math.ceil(idealHeight / policy.step) * policy.step
		]);
		for (const height of candidateHeights) {
			const candidate = `${width}x${height}`;
			const pixels = width * height;
			if (pixels > targetPixels || !isImageSizeAllowedByPolicy(candidate, policy)) continue;
			const ratioError = Math.abs(Math.log(width / height / desiredRatio));
			const pixelDeficit = 1 - pixels / targetPixels;
			const score = ratioError * 10 + pixelDeficit;
			if (
				!best ||
				score < best.score - Number.EPSILON ||
				(Math.abs(score - best.score) <= Number.EPSILON && pixels > best.pixels)
			) {
				best = { height, pixels, score, width };
			}
		}
	}

	return best ? `${best.width}x${best.height}` : null;
}
