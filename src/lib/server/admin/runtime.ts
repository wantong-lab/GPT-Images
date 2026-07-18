import type { Pool } from 'pg';

import { getConfig, type AppConfig } from '../config';
import { getDbPool } from '../db';
import { AppError } from '../errors';
import { createIntegrationRuntime } from '../integration/runtime';
import { AdminRepository } from './repository';
import { AdminService } from './service';

export class AdminRuntimeConfigurationError extends AppError {
	constructor() {
		super('INTERNAL_ERROR', '服务器暂时无法处理请求。', 500);
		this.name = 'AdminRuntimeConfigurationError';
	}
}

export interface AdminRuntime {
	repository: AdminRepository;
	service: AdminService;
}

let cachedRuntime: AdminRuntime | undefined;

export function createAdminRuntime(config: AppConfig, pool: Pool): AdminRuntime {
	if (!config.databaseUrl) throw new AdminRuntimeConfigurationError();
	const repository = new AdminRepository(pool);
	const integrationCoordinator = createIntegrationRuntime(config, pool).coordinator;
	return {
		repository,
		service: new AdminService(repository, config, integrationCoordinator)
	};
}

export function getAdminRuntime(): AdminRuntime {
	if (!cachedRuntime) {
		const config = getConfig();
		if (!config.databaseUrl) throw new AdminRuntimeConfigurationError();
		cachedRuntime = createAdminRuntime(config, getDbPool(config));
	}
	return cachedRuntime;
}

export function resetAdminRuntimeForTests(): void {
	cachedRuntime = undefined;
}
