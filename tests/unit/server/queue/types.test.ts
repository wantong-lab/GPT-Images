import { describe, expect, it } from 'vitest';

import {
	createImageGenerationJobPayload,
	parseImageGenerationJobPayload
} from '$lib/server/queue/types';

const jobId = '22222222-2222-4222-8222-222222222222';

describe('image generation queue payload', () => {
	it('creates the v1 payload with only version and UUID jobId', () => {
		expect(createImageGenerationJobPayload(jobId)).toEqual({ version: 1, jobId });
	});

	it('rejects credentials and unrelated fields', () => {
		expect(() =>
			parseImageGenerationJobPayload({ version: 1, jobId, token: 'secret' })
		).toThrow();
		expect(() => parseImageGenerationJobPayload({ version: 2, jobId })).toThrow();
		expect(() => parseImageGenerationJobPayload({ version: 1, jobId: 'not-a-uuid' })).toThrow();
	});
});
