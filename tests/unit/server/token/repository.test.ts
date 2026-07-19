import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';

import { modelCapabilitiesSchema } from '$lib/server/token/model-capabilities';
import {
	TokenRepository,
	TokenRepositoryUnavailableError
} from '$lib/server/token/repository';

const capabilities = {
	background: ['auto', 'transparent'],
	input_fidelity: ['high'],
	max_reference_images: 10,
	modes: ['generation', 'edit'],
	moderation: ['auto'],
	n: { default: 1, max: 4, min: 1 },
	output_compression: { default: 100, max: 100, min: 0, step: 1 },
	output_format: ['png', 'webp'],
	quality: ['auto', 'high'],
	schema_version: 1,
	size: ['1024x1024', '1536x1024'],
	supports_mask: true
} as const;

const arbitraryCapabilities = {
	...capabilities,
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
} as const;

function repositoryWith(rows: unknown[]) {
	const query = vi.fn().mockResolvedValue({ rows });
	return { query, repository: new TokenRepository({ query } as unknown as Pool) };
}

describe('model capability schema', () => {
	it('accepts the versioned, closed v1 shape', () => {
		expect(modelCapabilitiesSchema.parse(capabilities)).toEqual(capabilities);
	});

	it('accepts a closed v2 arbitrary size policy without weakening v1', () => {
		expect(modelCapabilitiesSchema.parse(arbitraryCapabilities)).toEqual(arbitraryCapabilities);
		expect(
			modelCapabilitiesSchema.safeParse({ ...capabilities, size_policy: arbitraryCapabilities.size_policy })
				.success
		).toBe(false);
		expect(modelCapabilitiesSchema.safeParse({ ...arbitraryCapabilities, size_policy: undefined }).success).toBe(
			false
		);
	});

	it.each([
		{ ...arbitraryCapabilities, size_policy: { ...arbitraryCapabilities.size_policy, max_width: 3839 } },
		{ ...arbitraryCapabilities, size_policy: { ...arbitraryCapabilities.size_policy, min_pixels: 9_000_000 } },
		{ ...arbitraryCapabilities, size_policy: { ...arbitraryCapabilities.size_policy, default_size: '1025x1024' } },
		{ ...arbitraryCapabilities, size_policy: { ...arbitraryCapabilities.size_policy, max_pixels: 1_048_576 } },
		{
			...arbitraryCapabilities,
			size_policy: { ...arbitraryCapabilities.size_policy, max_width: 1024, preset_ratios: ['1:1'] }
		},
		{
			...arbitraryCapabilities,
			size_policy: { ...arbitraryCapabilities.size_policy, resolution_tiers: ['4k', '2k'] }
		},
		{ ...arbitraryCapabilities, size_policy: { ...arbitraryCapabilities.size_policy, preset_ratios: ['auto'] } },
		{ ...arbitraryCapabilities, size_policy: { ...arbitraryCapabilities.size_policy, resolution_tiers: ['1k', '1k'] } },
		{ ...arbitraryCapabilities, size_policy: { ...arbitraryCapabilities.size_policy, preset_ratios: ['16:9', '16:9'] } }
	])('rejects an inconsistent v2 arbitrary size policy', (value) => {
		expect(modelCapabilitiesSchema.safeParse(value).success).toBe(false);
	});

	it.each([
		{ ...capabilities, schema_version: 2 },
		{ ...capabilities, internal_url: 'http://new-api:3000' },
		{ ...capabilities, modes: ['generation', 'generation'] },
		{ ...capabilities, n: { default: 5, max: 4, min: 1 } },
		{ ...capabilities, size: ['9000x9000'] },
		{ ...capabilities, output_compression: { default: 51, max: 100, min: 0, step: 10 } }
	])('rejects corrupt or unversioned capability JSON', (value) => {
		expect(modelCapabilitiesSchema.safeParse(value).success).toBe(false);
	});
});

describe('TokenRepository', () => {
	it('loads the managed internal URL without accepting a caller-selected setting key', async () => {
		const { query, repository } = repositoryWith([
			{ revision: '9', url: 'http://new-api:3000' }
		]);

		await expect(repository.getNewApiWebConfiguration()).resolves.toEqual({
			revision: 9,
			url: 'http://new-api:3000'
		});
		expect(query).toHaveBeenCalledWith(
			expect.stringContaining('current_integration_configuration')
		);
	});

	it('returns only strict enabled capability rows selected with bound model IDs', async () => {
		const { query, repository } = repositoryWith([
			{
				capabilities,
				display_name: 'GPT Image',
				model_id: 'gpt-image-1',
				reservation_bytes_per_output: '52428800'
			}
		]);

		await expect(repository.listEnabledModelCapabilities(['gpt-image-1', 'disabled-model'])).resolves.toEqual([
			{
				capabilities,
				displayName: 'GPT Image',
				modelId: 'gpt-image-1',
				reservationBytesPerOutput: 52_428_800
			}
		]);
		expect(query).toHaveBeenCalledWith(expect.stringContaining('enabled IS TRUE'), [
			['gpt-image-1', 'disabled-model']
		]);
		expect(query.mock.calls[0]?.[0]).not.toContain('disabled-model');
	});

	it.each([
		{
			capabilities: { ...capabilities, api_key: 'sk-canary-raw-key-1234567890' },
			display_name: 'GPT Image',
			model_id: 'gpt-image-1',
			reservation_bytes_per_output: '52428800'
		},
			{
				capabilities,
				display_name: `Leaked sk-canary-raw-key-1234567890`,
			model_id: 'gpt-image-1',
				reservation_bytes_per_output: '52428800'
			},
			{
				capabilities,
				display_name: 'Leaked_sk-canary-raw-key-1234567890_suffix',
				model_id: 'gpt-image-1',
				reservation_bytes_per_output: '52428800'
			},
		{
			capabilities,
			display_name: ' GPT Image ',
			model_id: 'gpt-image-1',
			reservation_bytes_per_output: '52428800'
		},
			{
				capabilities,
				display_name: 'GPT Image',
				model_id: 'model_sk-canary-raw-key-1234567890_suffix',
				reservation_bytes_per_output: '52428800'
			},
			{
				capabilities,
				display_name: 'GPT Image',
				model_id: 'foreign-model',
			reservation_bytes_per_output: '52428800'
		},
		{
			capabilities,
			display_name: 'GPT Image',
			model_id: 'gpt-image-1',
			reservation_bytes_per_output: '9007199254740992'
		}
	])('fails closed for corrupt or out-of-scope database rows', async (row) => {
		await expect(repositoryWith([row]).repository.listEnabledModelCapabilities(['gpt-image-1'])).rejects.toBeInstanceOf(
			TokenRepositoryUnavailableError
		);
	});

	it('rejects unsafe model input before querying PostgreSQL', async () => {
		const { query, repository } = repositoryWith([]);

		for (const modelId of ['../../secrets', 'model_sk-canary-raw-key-1234567890_suffix']) {
			await expect(repository.listEnabledModelCapabilities([modelId])).rejects.toBeInstanceOf(
				TokenRepositoryUnavailableError
			);
		}
		expect(query).not.toHaveBeenCalled();
	});
});
