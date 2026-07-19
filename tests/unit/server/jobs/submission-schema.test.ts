import { describe, expect, it } from 'vitest';

import { AppError } from '$lib/server/errors';
import type { ModelCapabilities } from '$lib/server/token/model-capabilities';
import {
	jobSubmissionRequestSchema,
	parseJobSubmissionRequestJson,
	validateSubmissionAgainstCapabilities,
	type JobSubmissionRequest,
	type SubmissionCapabilityContext
} from '$lib/server/jobs/submission-schema';

const completeRequest: JobSubmissionRequest = {
	background: 'opaque',
	input_fidelity: 'high',
	model: 'gpt-image-1',
	moderation: 'auto',
	n: 2,
	output_compression: 80,
	output_format: 'webp',
	prompt: '为产品生成白色背景图',
	quality: 'high',
	size: '1024x1024',
	token_id: 42
};

const completeCapabilities: ModelCapabilities = {
	background: ['auto', 'opaque', 'transparent'],
	input_fidelity: ['high', 'low'],
	max_reference_images: 10,
	modes: ['generation', 'edit'],
	moderation: ['auto', 'low'],
	n: { default: 1, max: 10, min: 1 },
	output_compression: { default: 80, max: 100, min: 0, step: 10 },
	output_format: ['jpeg', 'png', 'webp'],
	quality: ['auto', 'hd', 'high', 'low', 'medium', 'standard'],
	schema_version: 1,
	size: ['auto', '1024x1024', '1536x1024'],
	supports_mask: true
};

const arbitraryCapabilities: ModelCapabilities = {
	...completeCapabilities,
	schema_version: 2,
	size: ['auto'],
	size_policy: {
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
		preset_ratios: ['auto', '1:1', '3:4', '4:3', '3:2', '2:3', '9:16', '16:9', '4:7'],
		resolution_tiers: ['1k', '2k', '4k'],
		step: 16
	}
};

function context(overrides: Partial<SubmissionCapabilityContext> = {}): SubmissionCapabilityContext {
	return {
		capabilities: completeCapabilities,
		hasMask: false,
		maxOutputsPerJob: 10,
		referenceImageCount: 1,
		...overrides
	};
}

function expectCombinationError(operation: () => unknown, fields: string[]): void {
	let caught: unknown;
	try {
		operation();
	} catch (error) {
		caught = error;
	}
	expect(caught).toBeInstanceOf(AppError);
	expect(caught).toMatchObject({
		code: 'INVALID_PARAMETER_COMBINATION',
		details: { fields },
		status: 422
	});
}

describe('job submission request schema', () => {
	it('accepts the closed request shape without trimming or adding mutable defaults', () => {
		expect(jobSubmissionRequestSchema.parse(completeRequest)).toEqual(completeRequest);
	});

	it('parses strict JSON and rejects malformed, non-object, duplicate-wrapper and unknown fields', () => {
		expect(parseJobSubmissionRequestJson(JSON.stringify(completeRequest))).toEqual(completeRequest);

		for (const value of [
			'{',
			'null',
			'[]',
			JSON.stringify({ ...completeRequest, api_key: 'sk-canary-raw-key-1234567890' })
		]) {
			expect(() => parseJobSubmissionRequestJson(value)).toThrow();
		}
	});

	it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '42', null])(
		'rejects a non-canonical positive safe token_id: %s',
		(tokenId) => {
			expect(jobSubmissionRequestSchema.safeParse({ ...completeRequest, token_id: tokenId }).success).toBe(false);
		}
	);

	it('accepts the safe Token and numeric request boundaries', () => {
		for (const token_id of [1, Number.MAX_SAFE_INTEGER]) {
			expect(jobSubmissionRequestSchema.safeParse({ ...completeRequest, token_id }).success).toBe(true);
		}
		for (const n of [1, 10]) {
			expect(jobSubmissionRequestSchema.safeParse({ ...completeRequest, n }).success).toBe(true);
		}
		for (const output_compression of [0, 100]) {
			expect(jobSubmissionRequestSchema.safeParse({ ...completeRequest, output_compression }).success).toBe(
				true
			);
		}
		expect(jobSubmissionRequestSchema.safeParse({ ...completeRequest, size: '5000x5000' }).success).toBe(
			true
		);
	});

	it('preserves normal prompt text while rejecting invalid or credential-shaped content', () => {
		const maximum = 'p'.repeat(32_000);
		expect(jobSubmissionRequestSchema.parse({ ...completeRequest, prompt: maximum }).prompt).toBe(maximum);
		for (const prompt of [
			'  preserve surrounding spaces  ',
			'line one\nline two\twith a tab',
			'画一幅海边日出，保留温暖的橙色光线'
		]) {
			expect(jobSubmissionRequestSchema.parse({ ...completeRequest, prompt }).prompt).toBe(prompt);
		}

		for (const prompt of [
			'',
			'   ',
			'p'.repeat(32_001),
			'prefix\0suffix',
			'use sk-canary-raw-key-1234567890 as visible artwork text',
			'Authorization: Bearer canary-credential-1234',
			'password=hunter2',
			'postgres://image_user:canary-password@image-postgres/image_platform',
			'https://example.test/render?token=canary-token'
		]) {
			expect(jobSubmissionRequestSchema.safeParse({ ...completeRequest, prompt }).success).toBe(false);
		}
	});

	it.each([0, -1, 1.5, 11, Number.MAX_SAFE_INTEGER, '2'])('rejects an invalid output count: %s', (n) => {
		expect(jobSubmissionRequestSchema.safeParse({ ...completeRequest, n }).success).toBe(false);
	});

	it('accepts every supported optional enum value and bounded size syntax', () => {
		for (const quality of ['auto', 'hd', 'high', 'low', 'medium', 'standard']) {
			expect(jobSubmissionRequestSchema.safeParse({ ...completeRequest, quality }).success).toBe(true);
		}
		for (const output_format of ['jpeg', 'png', 'webp']) {
			expect(jobSubmissionRequestSchema.safeParse({ ...completeRequest, output_format }).success).toBe(true);
		}
		for (const background of ['auto', 'opaque', 'transparent']) {
			expect(jobSubmissionRequestSchema.safeParse({ ...completeRequest, background }).success).toBe(true);
		}
		for (const moderation of ['auto', 'low']) {
			expect(jobSubmissionRequestSchema.safeParse({ ...completeRequest, moderation }).success).toBe(true);
		}
		for (const input_fidelity of ['high', 'low']) {
			expect(jobSubmissionRequestSchema.safeParse({ ...completeRequest, input_fidelity }).success).toBe(true);
		}
		for (const size of ['auto', '16x16', '1024x1024', '4096x4096']) {
			expect(jobSubmissionRequestSchema.safeParse({ ...completeRequest, size }).success).toBe(true);
		}
	});

	it.each([
		['quality', 'ultra'],
		['output_format', 'gif'],
		['background', 'alpha'],
		['moderation', 'strict'],
		['input_fidelity', 'medium'],
		['size', '8193x1024'],
		['size', '5001x5000'],
		['output_compression', -1],
		['output_compression', 101],
		['output_compression', 1.5]
	])('rejects invalid optional field %s=%s', (field, value) => {
		expect(jobSubmissionRequestSchema.safeParse({ ...completeRequest, [field]: value }).success).toBe(false);
	});
});

describe('submission capability intersection', () => {
	it('accepts arbitrary v2 sizes while preserving the independent quality field', () => {
		for (const size of ['1024x1024', '2560x1440', '3824x2144', '2144x3824']) {
			expect(
				validateSubmissionAgainstCapabilities(
					{ ...completeRequest, quality: 'high', size },
					context({ capabilities: arbitraryCapabilities })
				)
			).toBe('edit');
		}
	});

	it('rejects v2 sizes outside edge, step, pixel or aspect limits', () => {
		for (const size of ['1025x1024', '512x512', '3824x512', '3840x2160', '3824x3824']) {
			expectCombinationError(
				() =>
					validateSubmissionAgainstCapabilities(
						{ ...completeRequest, size },
						context({ capabilities: arbitraryCapabilities })
					),
				['size']
			);
		}
	});

	it('keeps auto and arbitrary sizing explicit in the capability version', () => {
		expect(
			validateSubmissionAgainstCapabilities(
				{ ...completeRequest, size: 'auto' },
				context({ capabilities: arbitraryCapabilities })
			)
		).toBe('edit');
		expectCombinationError(
			() =>
				validateSubmissionAgainstCapabilities(
					{ ...completeRequest, size: 'auto' },
					context({ capabilities: { ...arbitraryCapabilities, size: undefined } })
				),
			['size']
		);
		expectCombinationError(
			() =>
				validateSubmissionAgainstCapabilities(
					{ ...completeRequest, size: '1088x1088' },
					context({ capabilities: completeCapabilities })
				),
			['size']
		);
	});

	it('derives generation without references and edit with references', () => {
		const generationRequest = { ...completeRequest };
		delete generationRequest.input_fidelity;
		expect(
			validateSubmissionAgainstCapabilities(generationRequest, context({ referenceImageCount: 0 }))
		).toBe('generation');
		expect(validateSubmissionAgainstCapabilities(completeRequest, context())).toBe('edit');
	});

	it('keeps omitted moderation compatible when the model does not declare that capability', () => {
		const request = { ...completeRequest };
		delete request.moderation;

		expect(
			validateSubmissionAgainstCapabilities(
				jobSubmissionRequestSchema.parse(request),
				context({ capabilities: { ...completeCapabilities, moderation: undefined } })
			)
		).toBe('edit');
	});

	it('rejects a mask without a reference, unsupported masks, and reference overflow', () => {
		expectCombinationError(
			() =>
				validateSubmissionAgainstCapabilities(completeRequest, context({ hasMask: true, referenceImageCount: 0 })),
			['images', 'mask']
		);
		expectCombinationError(
			() =>
				validateSubmissionAgainstCapabilities(
					completeRequest,
					context({ capabilities: { ...completeCapabilities, supports_mask: false }, hasMask: true })
				),
			['mask']
		);
		expectCombinationError(
			() =>
				validateSubmissionAgainstCapabilities(
					completeRequest,
					context({
						capabilities: { ...completeCapabilities, max_reference_images: 1 },
						referenceImageCount: 2
					})
				),
			['images']
		);
	});

	it('rejects generation or edit modes omitted by the model', () => {
		const generationRequest = { ...completeRequest };
		delete generationRequest.input_fidelity;
		expectCombinationError(
			() =>
				validateSubmissionAgainstCapabilities(
					generationRequest,
					context({
						capabilities: { ...completeCapabilities, modes: ['edit'] },
						referenceImageCount: 0
					})
				),
			['images']
		);
		expectCombinationError(
			() =>
				validateSubmissionAgainstCapabilities(
					completeRequest,
					context({
						capabilities: {
							...completeCapabilities,
							max_reference_images: 0,
							modes: ['generation'],
							supports_mask: false
						}
					})
				),
			['images']
		);
	});

	it('intersects n with both model and global limits', () => {
		expectCombinationError(
			() => validateSubmissionAgainstCapabilities(completeRequest, context({ maxOutputsPerJob: 1 })),
			['n']
		);
		expectCombinationError(
			() =>
				validateSubmissionAgainstCapabilities(
					{ ...completeRequest, n: 1 },
					context({ capabilities: { ...completeCapabilities, n: { default: 2, max: 4, min: 2 } } })
				),
			['n']
		);
		expectCombinationError(
			() =>
				validateSubmissionAgainstCapabilities(
					{ ...completeRequest, n: 5 },
					context({ capabilities: { ...completeCapabilities, n: { default: 2, max: 4, min: 1 } } })
				),
			['n']
		);
	});

	it.each([
		['background', { background: undefined }],
		['input_fidelity', { input_fidelity: undefined }],
		['moderation', { moderation: undefined }],
		['output_compression', { output_compression: undefined }],
		['output_format', { output_format: undefined }],
		['quality', { quality: undefined }],
		['size', { size: undefined }]
	] as const)('rejects provided %s when the capability is absent', (field, capabilityOverride) => {
		expectCombinationError(
			() =>
				validateSubmissionAgainstCapabilities(
					completeRequest,
					context({ capabilities: { ...completeCapabilities, ...capabilityOverride } })
				),
			[field]
		);
	});

	it.each([
		['background', 'transparent', { background: ['auto', 'opaque'] }],
		['input_fidelity', 'low', { input_fidelity: ['high'] }],
		['moderation', 'low', { moderation: ['auto'] }],
		['output_format', 'webp', { output_format: ['png'] }],
		['quality', 'low', { quality: ['high'] }],
		['size', '1536x1024', { size: ['1024x1024'] }]
	] as const)('rejects %s values outside the model whitelist', (field, value, capabilityOverride) => {
		expectCombinationError(
			() =>
				validateSubmissionAgainstCapabilities(
					{ ...completeRequest, [field]: value },
					context({
						capabilities: {
							...completeCapabilities,
							...capabilityOverride
						} as unknown as ModelCapabilities
					})
				),
			[field]
		);
	});

	it('enforces compression min, max and step', () => {
		const compressionCapabilities: ModelCapabilities = {
			...completeCapabilities,
			output_compression: { default: 50, max: 90, min: 10, step: 10 }
		};
		for (const output_compression of [10, 20, 50, 90]) {
			expect(
				validateSubmissionAgainstCapabilities(
					{ ...completeRequest, output_compression },
					context({ capabilities: compressionCapabilities })
				)
			).toBe('edit');
		}
		for (const output_compression of [0, 11, 91]) {
			expectCombinationError(
				() =>
					validateSubmissionAgainstCapabilities(
						{ ...completeRequest, output_compression },
						context({ capabilities: compressionCapabilities })
					),
				['output_compression']
			);
		}
	});

	it('enforces output format relationships for transparency and compression', () => {
		expectCombinationError(
			() =>
				validateSubmissionAgainstCapabilities(
					{ ...completeRequest, background: 'transparent', output_format: 'jpeg' },
					context()
				),
			['output_format', 'background']
		);
		for (const output_format of ['png', undefined] as const) {
			expectCombinationError(
				() =>
					validateSubmissionAgainstCapabilities(
						{ ...completeRequest, output_format },
						context()
					),
				['output_format', 'output_compression']
			);
		}
		for (const output_format of ['jpeg', 'webp'] as const) {
			expect(
				validateSubmissionAgainstCapabilities({ ...completeRequest, output_format }, context())
			).toBe('edit');
		}
	});

	it('rejects input_fidelity for generations even when the model exposes the option', () => {
		expectCombinationError(
			() => validateSubmissionAgainstCapabilities(completeRequest, context({ referenceImageCount: 0 })),
			['input_fidelity']
		);
	});

	it('fails closed for invalid server-controlled limits and media counts', () => {
		for (const invalidContext of [
			context({ maxOutputsPerJob: 0 }),
			context({ maxOutputsPerJob: 1.5 }),
			context({ referenceImageCount: -1 }),
			context({ referenceImageCount: 11 })
		]) {
			expect(() => validateSubmissionAgainstCapabilities(completeRequest, invalidContext)).toThrow(
				'Invalid submission capability context'
			);
		}
	});
});
