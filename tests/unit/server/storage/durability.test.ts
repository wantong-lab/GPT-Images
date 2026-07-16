import { describe, expect, it, vi } from 'vitest';

import { syncDirectory } from '$lib/server/storage/durability';

function errorWithCode(code: string): Error & { code: string } {
	return Object.assign(new Error(code), { code });
}

describe('directory durability', () => {
	it('synchronizes and closes the directory handle', async () => {
		const sync = vi.fn().mockResolvedValue(undefined);
		const close = vi.fn().mockResolvedValue(undefined);
		const openDirectory = vi.fn().mockResolvedValue({ sync, close });

		await syncDirectory('/storage', openDirectory as never);

		expect(sync).toHaveBeenCalledOnce();
		expect(close).toHaveBeenCalledOnce();
	});

	it.each(['EINVAL', 'ENOSYS', 'ENOTSUP'])('ignores only unsupported directory fsync error %s', async (code) => {
		const close = vi.fn().mockResolvedValue(undefined);
		const openDirectory = vi.fn().mockResolvedValue({
			close,
			sync: vi.fn().mockRejectedValue(errorWithCode(code))
		});

		await expect(syncDirectory('/storage', openDirectory as never)).resolves.toBeUndefined();
		expect(close).toHaveBeenCalledOnce();
	});

	it.each(['EIO', 'ENOSPC', 'EROFS'])('propagates real durability failure %s', async (code) => {
		const close = vi.fn().mockResolvedValue(undefined);
		const openDirectory = vi.fn().mockResolvedValue({
			close,
			sync: vi.fn().mockRejectedValue(errorWithCode(code))
		});

		await expect(syncDirectory('/storage', openDirectory as never)).rejects.toMatchObject({ code });
		expect(close).toHaveBeenCalledOnce();
	});
});
