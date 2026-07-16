import { describe, expect, it, vi } from 'vitest';

import { checkDatabase, pingDatabase } from '$lib/server/db/health';

describe('database health', () => {
	it('requires the application schema during the database round-trip', async () => {
		const query = vi.fn().mockResolvedValue({ rows: [{ ready: true }] });

		await pingDatabase({ query } as never);

		expect(query).toHaveBeenCalledWith(expect.stringContaining("to_regclass('schema_migrations')"));
	});

	it('rejects a reachable database whose schema has not been migrated', async () => {
		const query = vi.fn().mockResolvedValue({ rows: [{ ready: false }] });

		await expect(pingDatabase({ query } as never)).rejects.toThrow('schema is not ready');
		expect(await checkDatabase({ query } as never)).toEqual({ ok: false });
	});

	it('returns a non-sensitive failure result for an unavailable database', async () => {
		const query = vi.fn().mockRejectedValue(new Error('password=should-not-escape'));

		expect(await checkDatabase({ query } as never)).toEqual({ ok: false });
	});
});
