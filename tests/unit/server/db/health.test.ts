import { describe, expect, it, vi } from 'vitest';

import { checkDatabase, pingDatabase } from '$lib/server/db/health';

describe('database health', () => {
	it('runs a minimal SELECT 1 round-trip', async () => {
		const query = vi.fn().mockResolvedValue({ rows: [{ '?column?': 1 }] });

		await pingDatabase({ query } as never);

		expect(query).toHaveBeenCalledWith('SELECT 1');
	});

	it('returns a non-sensitive failure result for an unavailable database', async () => {
		const query = vi.fn().mockRejectedValue(new Error('password=should-not-escape'));

		expect(await checkDatabase({ query } as never)).toEqual({ ok: false });
	});
});
