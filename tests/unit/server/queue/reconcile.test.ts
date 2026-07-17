import { describe, expect, it, vi } from 'vitest';

import { reconcileQueuedImageJobs } from '$lib/server/queue/reconcile';

const firstId = '11111111-1111-4111-8111-111111111111';
const secondId = '22222222-2222-4222-8222-222222222222';

function database(ids: string[]) {
	return {
		query: vi.fn().mockResolvedValue({
			rows: ids.map((id, index) => ({
				created_cursor: `2026-01-01T00:00:${String(index).padStart(2, '0')}.000000Z`,
				id
			}))
		})
	};
}

describe('queued job reconciliation', () => {
	it('reenqueues missing Redis jobs with the minimal durable payload', async () => {
		const add = vi.fn().mockResolvedValue({ id: firstId });
		const queue = { getJob: vi.fn().mockResolvedValue(undefined), add };

		await expect(reconcileQueuedImageJobs(database([firstId]) as never, queue as never)).resolves.toEqual({
			examined: 1,
			existing: 0,
			reenqueued: 1,
			removedTerminal: 0
		});
		expect(add).toHaveBeenCalledWith(
			'generate-image',
			{ version: 1, jobId: firstId },
			expect.objectContaining({ jobId: firstId, attempts: 1 })
		);
	});

	it('keeps active jobs and replaces stale terminal records', async () => {
		const remove = vi.fn().mockResolvedValue(undefined);
		const active = { getState: vi.fn().mockResolvedValue('active'), remove: vi.fn() };
		const terminal = { getState: vi.fn().mockResolvedValue('failed'), remove };
		const add = vi.fn().mockResolvedValue({ id: secondId });
		const queue = {
			getJob: vi.fn().mockResolvedValueOnce(active).mockResolvedValueOnce(terminal),
			add
		};

		await expect(
			reconcileQueuedImageJobs(database([firstId, secondId]) as never, queue as never)
		).resolves.toEqual({ examined: 2, existing: 1, reenqueued: 1, removedTerminal: 1 });
		expect(active.remove).not.toHaveBeenCalled();
		expect(remove).toHaveBeenCalledOnce();
		expect(add).toHaveBeenCalledOnce();
	});

	it('removes an orphaned unknown-state hash before reenqueuing the same job ID', async () => {
		const remove = vi.fn().mockResolvedValue(undefined);
		const add = vi.fn().mockResolvedValue({ id: firstId });
		const queue = {
			getJob: vi.fn().mockResolvedValue({ getState: vi.fn().mockResolvedValue('unknown'), remove }),
			add
		};

		await reconcileQueuedImageJobs(database([firstId]) as never, queue as never);

		expect(remove).toHaveBeenCalledOnce();
		expect(remove.mock.invocationCallOrder[0]).toBeLessThan(add.mock.invocationCallOrder[0] ?? Infinity);
	});

	it('paginates past an existing first batch to recover later missing jobs', async () => {
		const firstCreatedAt = '2026-01-01T00:00:00.000001Z';
		const secondCreatedAt = '2026-01-01T00:00:00.000002Z';
		const query = vi
			.fn()
			.mockResolvedValueOnce({ rows: [{ created_cursor: firstCreatedAt, id: firstId }] })
			.mockResolvedValueOnce({ rows: [{ created_cursor: secondCreatedAt, id: secondId }] })
			.mockResolvedValueOnce({ rows: [] });
		const add = vi.fn().mockResolvedValue({ id: secondId });
		const queue = {
			getJob: vi
				.fn()
				.mockResolvedValueOnce({ getState: vi.fn().mockResolvedValue('waiting') })
				.mockResolvedValueOnce(undefined),
			add
		};

		await expect(reconcileQueuedImageJobs({ query } as never, queue as never, 1)).resolves.toEqual({
			examined: 2,
			existing: 1,
			reenqueued: 1,
			removedTerminal: 0
		});
		expect(query).toHaveBeenNthCalledWith(2, expect.any(String), [1, firstCreatedAt, firstId]);
		expect(add).toHaveBeenCalledOnce();
	});
});
