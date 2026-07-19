import { describe, expect, it } from 'vitest';

import {
	IMAGE_ASPECT_RATIO_IDS,
	RESOLUTION_TIER_IDS,
	applyImageSizeToPrompt,
	imageSizePromptLine,
	isArbitraryImageSizePolicy,
	isImageSizeAllowedByPolicy,
	parseConcreteImageSize,
	resolutionTierTargetPixels,
	resolveResolutionSize,
	type ArbitraryImageSizePolicy
} from '$lib/image-size';

const policy: ArbitraryImageSizePolicy = {
	default_size: '1024x1024',
	max_aspect_ratio: 3,
	max_height: 3824,
	max_pixels: 8_294_400,
	max_width: 3824,
	min_aspect_ratio: 1 / 3,
	min_height: 512,
	min_pixels: 655_360,
	min_width: 512,
	mode: 'arbitrary',
	preset_ratios: [...IMAGE_ASPECT_RATIO_IDS],
	resolution_tiers: [...RESOLUTION_TIER_IDS],
	step: 16
};

describe('image size policy', () => {
	it('recognizes a complete arbitrary policy and rejects incomplete client data', () => {
		expect(isArbitraryImageSizePolicy(policy)).toBe(true);
		expect(isArbitraryImageSizePolicy({ ...policy, default_size: '1025x1024' })).toBe(false);
		expect(isArbitraryImageSizePolicy({ ...policy, resolution_tiers: ['8k'] })).toBe(false);
		expect(isArbitraryImageSizePolicy({ ...policy, step: undefined })).toBe(false);
	});

	it('maps the official square, 2K and conservative 4K references exactly', () => {
		expect(resolveResolutionSize('1k', '1:1', policy)).toBe('1024x1024');
		expect(resolveResolutionSize('2k', '1:1', policy)).toBe('1920x1920');
		expect(resolveResolutionSize('4k', '1:1', policy)).toBe('2880x2880');
		expect(resolveResolutionSize('2k', '16:9', policy)).toBe('2560x1440');
		expect(resolveResolutionSize('4k', '16:9', policy)).toBe('3824x2144');
		expect(resolveResolutionSize('4k', '9:16', policy)).toBe('2144x3824');
	});

	it('keeps every tier and prototype ratio inside the same upstream constraints', () => {
		for (const tier of RESOLUTION_TIER_IDS) {
			for (const ratio of IMAGE_ASPECT_RATIO_IDS.filter((candidate) => candidate !== 'auto')) {
				const size = resolveResolutionSize(tier, ratio, policy);
				expect(size, `${tier}/${ratio}`).not.toBeNull();
				expect(isImageSizeAllowedByPolicy(size!, policy), `${tier}/${ratio}=${size}`).toBe(true);
				const parsed = parseConcreteImageSize(size!);
				expect(parsed!.width * parsed!.height).toBeLessThanOrEqual(
					resolutionTierTargetPixels(tier)
				);
				if (ratio === '9:16' || ratio === '3:4' || ratio === '2:3' || ratio === '4:7') {
					expect(parsed!.height).toBeGreaterThan(parsed!.width);
				}
				if (ratio === '16:9' || ratio === '4:3' || ratio === '3:2') {
					expect(parsed!.width).toBeGreaterThan(parsed!.height);
				}
			}
		}
	});

	it('rejects non-multiples, low pixels, oversized edges, aspect overflow and pixel overflow', () => {
		for (const size of ['1025x1024', '512x512', '3824x512', '3840x2160', '3824x3824']) {
			expect(isImageSizeAllowedByPolicy(size, policy), size).toBe(false);
		}
		expect(isImageSizeAllowedByPolicy('3824x2144', policy)).toBe(true);
	});
});

describe('image size prompt annotation', () => {
	it('formats preset-aligned and custom aspect ratios for the prompt', () => {
		expect(imageSizePromptLine('3824x2144')).toBe('图片尺寸16:9，像素 3824x2144');
		expect(imageSizePromptLine('1024x1024')).toBe('图片尺寸1:1，像素 1024x1024');
		expect(imageSizePromptLine('1504x1024')).toBe('图片尺寸47:32，像素 1504x1024');
	});

	it('replaces an existing automatic annotation instead of duplicating it', () => {
		expect(
			applyImageSizeToPrompt(
				'画面主体保持居中\n图片尺寸16:9，像素 2560x1440',
				'3824x2144',
				policy
			)
		).toBe('画面主体保持居中\n图片尺寸16:9，像素 3824x2144');
	});

	it('preserves the user prompt whitespace while removing duplicate size lines', () => {
		expect(
			applyImageSizeToPrompt(
				'  保留前导空格\n图片尺寸1:1，像素 1024x1024\n图片尺寸16:9，像素 2560x1440',
				'3824x2144',
				policy
			)
		).toBe('  保留前导空格\n图片尺寸16:9，像素 3824x2144');
	});

	it('appends to an empty prompt and leaves policy-invalid sizes unchanged', () => {
		expect(applyImageSizeToPrompt('', '1024x1024', policy)).toBe(
			'图片尺寸1:1，像素 1024x1024'
		);
		expect(applyImageSizeToPrompt('原有提示词', '512x512', policy)).toBe('原有提示词');
		expect(applyImageSizeToPrompt('原有提示词', 'not-a-size', policy)).toBe('原有提示词');
	});
});
