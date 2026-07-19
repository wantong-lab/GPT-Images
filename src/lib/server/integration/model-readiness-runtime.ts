import type { Pool } from 'pg';

import { getConfig, type AppConfig } from '../config';
import { getDbPool } from '../db';
import { logger } from '../logger';
import { NewApiHmacClient } from '../new-api/hmac-client';
import { validateInternalBaseUrl } from '../security/urls';
import { ModelReadinessDispatcher } from './model-readiness-dispatcher';
import { ModelReadinessRepository } from './model-readiness-repository';

const MODEL_READINESS_RESPONSE_LIMIT = 64 * 1_024;

export interface ModelReadinessRuntime {
	dispatcher: ModelReadinessDispatcher;
	repository: ModelReadinessRepository;
}

let cachedRuntime: ModelReadinessRuntime | undefined;

export function createModelReadinessRuntime(config: AppConfig, pool: Pool): ModelReadinessRuntime {
	if (!config.databaseUrl || !config.imageSsoHmacFile) {
		throw new Error('Model readiness delivery is not configured');
	}
	const repository = new ModelReadinessRepository(pool);
	return {
		dispatcher: new ModelReadinessDispatcher({
			clientFor: (baseUrl, integrationRevision) =>
				new NewApiHmacClient({
					baseUrl: validateInternalBaseUrl(baseUrl),
					maxResponseBytes: MODEL_READINESS_RESPONSE_LIMIT,
					revision: integrationRevision,
					secretFile: config.imageSsoHmacFile!,
					service: 'web'
				}),
			logger,
			repository
		}),
		repository
	};
}

export function getModelReadinessRuntime(): ModelReadinessRuntime {
	if (!cachedRuntime) {
		const config = getConfig();
		if (!config.databaseUrl) throw new Error('Model readiness database is not configured');
		cachedRuntime = createModelReadinessRuntime(config, getDbPool(config));
	}
	return cachedRuntime;
}

export function resetModelReadinessRuntimeForTests(): void {
	cachedRuntime = undefined;
}
