import { describe, expect, it, vi } from 'vitest';

import { checkRedis, pingRedis } from '$lib/server/queue/health';

describe('Redis health', () => {
	it('runs PING', async () => {
		const ping = vi.fn().mockResolvedValue('PONG');
		await pingRedis({ ping } as never);
		expect(ping).toHaveBeenCalledOnce();
	});

	it('explicitly connects a lazy connection before the first PING', async () => {
		const connect = vi.fn().mockResolvedValue(undefined);
		const ping = vi.fn().mockResolvedValue('PONG');
		await pingRedis({ status: 'wait', connect, ping } as never);
		expect(connect).toHaveBeenCalledOnce();
		expect(ping).toHaveBeenCalledOnce();
	});

	it('returns a non-sensitive failure result when Redis is unavailable', async () => {
		const ping = vi.fn().mockRejectedValue(new Error('password=should-not-escape'));
		expect(await checkRedis({ ping } as never)).toEqual({ ok: false });
	});
});
