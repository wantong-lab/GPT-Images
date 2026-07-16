import { beforeEach, describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';

const fileTypeMocks = vi.hoisted(() => ({ fileTypeFromBuffer: vi.fn() }));

vi.mock('file-type', () => ({ fileTypeFromBuffer: fileTypeMocks.fileTypeFromBuffer }));

import { validateImageBuffer } from '$lib/server/storage';

describe('image decoder format agreement', () => {
	beforeEach(() => {
		fileTypeMocks.fileTypeFromBuffer.mockReset();
	});

	it('rejects media when magic detection and the full decoder identify different formats', async () => {
		const jpeg = await sharp({
			create: { background: { b: 30, g: 20, r: 10 }, channels: 3, height: 2, width: 2 }
		})
			.jpeg()
			.toBuffer();
		fileTypeMocks.fileTypeFromBuffer.mockResolvedValue({ ext: 'png', mime: 'image/png' });

		await expect(validateImageBuffer(jpeg, 'reference')).rejects.toMatchObject({
			code: 'STORAGE_INVALID_IMAGE'
		});
	});
});
