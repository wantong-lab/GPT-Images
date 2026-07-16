import type Redis from 'ioredis';

export async function pingRedis(connection: Redis): Promise<void> {
	// lazyConnect keeps construction side-effect free; health is the explicit connection boundary.
	if (connection.status === 'wait') await connection.connect();
	await connection.ping();
}

export async function checkRedis(connection: Redis): Promise<{ ok: boolean }> {
	try {
		await pingRedis(connection);
		return { ok: true };
	} catch {
		return { ok: false };
	}
}
