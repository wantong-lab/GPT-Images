import { randomUUID } from 'node:crypto';

import type { Pool } from 'pg';

import { getConfig } from '../src/lib/server/config.js';
import { closeDbPool, createDbPool } from '../src/lib/server/db/index.js';
import { IntegrationRepository } from '../src/lib/server/integration/repository.js';
import { IntegrationService } from '../src/lib/server/integration/service.js';

let pool: Pool | undefined;

try {
	const config = getConfig();
	if (!config.databaseUrl || !config.appOrigin) {
		throw new Error('Recovery issuer is not configured');
	}
	pool = createDbPool(config);
	const service = new IntegrationService(new IntegrationRepository(pool));
	const issued = await service.issueRecoveryCredential(randomUUID());
	console.info('已签发一次性 New API 地址恢复凭据。');
	console.info(`打开：${config.appOrigin}/recovery#token=${issued.token}`);
	console.info(`恢复凭据有效期至：${issued.expiresAt.toISOString()}`);
} catch {
	console.error('无法签发恢复凭据。只有已完成配对的部署可以进入恢复流程。');
	process.exitCode = 1;
} finally {
	if (pool) await closeDbPool(pool);
}
