import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const durability = vi.hoisted(() => ({ syncDirectory: vi.fn() }));
vi.mock('$lib/server/storage/durability', () => durability);

import { FileStorage } from '$lib/server/storage/file-store';

const userId = '11111111-1111-4111-8111-111111111111';
const jobId = '22222222-2222-4222-8222-222222222222';
const fileId = '33333333-3333-4333-8333-333333333333';
const roots: string[] = [];

afterEach(async () => {
	durability.syncDirectory.mockReset();
	for (const root of roots.splice(0)) await rm(root, { force: true, recursive: true });
});

describe('FileStorage commit compensation', () => {
	it('removes an installed final object when the directory durability sync fails', async () => {
		const root = await mkdtemp(path.join(tmpdir(), 'image-store-sync-failure-'));
		roots.push(root);
		durability.syncDirectory.mockRejectedValue(new Error('fsync path canary'));
		const storage = new FileStorage({ root });
		const key = `users/${userId}/${jobId}/${fileId}.png`;

		await expect(
			storage.put({ userId, jobId, fileId, extension: 'png', data: Buffer.from('payload') })
		).rejects.toMatchObject({ code: 'STORAGE_IO_ERROR' });
		await expect(storage.stat(key)).rejects.toMatchObject({ code: 'STORAGE_NOT_FOUND' });
	});
});
