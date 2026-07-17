import { describe, expect, it, vi } from 'vitest';

import { listQueuedImageJobIds, listQueuedImageJobs } from '$lib/server/db/jobs';

describe('queued image job query', () => {
	it('reads only queued IDs in deterministic order with a bounded limit', async () => {
		const query = vi.fn().mockResolvedValue({
			rows: [
				{
					created_cursor: '2026-01-01T00:00:00.123456Z',
					id: '11111111-1111-4111-8111-111111111111'
				}
			]
		});

		await expect(listQueuedImageJobIds({ query } as never, 25)).resolves.toEqual([
			'11111111-1111-4111-8111-111111111111'
		]);
		expect(query).toHaveBeenCalledWith(expect.stringContaining("WHERE status = 'queued'"), [25, null, null]);
		expect(query.mock.calls[0]?.[0]).toContain('to_char');
		expect(query.mock.calls[0]?.[0]).toContain('ORDER BY created_at ASC, id ASC');
	});

	it('uses an exact PostgreSQL microsecond and UUID keyset cursor for later pages', async () => {
		const createdAtCursor = '2026-01-02T03:04:05.123456Z';
		const id = '22222222-2222-4222-8222-222222222222';
		const query = vi.fn().mockResolvedValue({ rows: [] });

		await listQueuedImageJobs({ query } as never, 10, { createdAtCursor, id });

		expect(query).toHaveBeenCalledWith(expect.stringContaining('(created_at, id) >'), [
			10,
			createdAtCursor,
			id
		]);
	});

	it('rejects malformed PostgreSQL cursor rows instead of silently degrading precision', async () => {
		const query = vi.fn().mockResolvedValue({
			rows: [{ created_cursor: '2026-01-01T00:00:00.123Z', id: '11111111-1111-4111-8111-111111111111' }]
		});

		await expect(listQueuedImageJobs({ query } as never)).rejects.toThrow('invalid queued job cursor');
	});

	it.each([0, -1, 1.5, 1_001])('rejects unsafe scan limit %s', async (limit) => {
		const query = vi.fn();
		await expect(listQueuedImageJobIds({ query } as never, limit)).rejects.toBeInstanceOf(RangeError);
		expect(query).not.toHaveBeenCalled();
	});
});
