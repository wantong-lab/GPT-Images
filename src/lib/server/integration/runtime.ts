import type { Pool } from 'pg';

import { getConfig, type AppConfig } from '../config';
import { getDbPool } from '../db';
import { getRedisConnection } from '../queue';
import { IntegrationPromotionCoordinator } from './coordinator';
import { PairingAgentClient } from './pairing-client';
import { IntegrationPromotionRepository } from './promotion-repository';
import {
	IntegrationRequestAuthenticator,
	RedisIntegrationReplayStore
} from './request-auth';
import { IntegrationRepository } from './repository';
import { IntegrationService } from './service';

export interface IntegrationRuntime {
	authenticator?: IntegrationRequestAuthenticator;
	coordinator?: IntegrationPromotionCoordinator;
	promotionRepository: IntegrationPromotionRepository;
	repository: IntegrationRepository;
	service: IntegrationService;
}

let cachedRuntime: IntegrationRuntime | undefined;

export function createIntegrationRuntime(config: AppConfig, pool: Pool): IntegrationRuntime {
	if (!config.databaseUrl) throw new Error('Integration database is not configured');
	const repository = new IntegrationRepository(pool);
	const promotionRepository = new IntegrationPromotionRepository(pool);
	const pairingAgent =
		config.imagePairingAgentUrl && config.imageSsoHmacFile
			? new PairingAgentClient(config.imagePairingAgentUrl, config.imageSsoHmacFile)
			: undefined;
	const configured = Boolean(
		config.appOrigin && config.imageSsoHmacFile && config.redisUrl && pairingAgent
	);
	const coordinator = configured
		? new IntegrationPromotionCoordinator({
				appOrigin: config.appOrigin!,
				pairingAgent,
				repository: promotionRepository,
				webSecretFile: config.imageSsoHmacFile!
			})
		: undefined;
	const authenticator = configured
		? new IntegrationRequestAuthenticator({
				replayStore: new RedisIntegrationReplayStore(getRedisConnection(config)),
				secretFile: config.imageSsoHmacFile!
			})
		: undefined;
	return {
		authenticator,
		coordinator,
		promotionRepository,
		repository,
		service: new IntegrationService(repository, undefined, undefined, pairingAgent, coordinator)
	};
}

export function getIntegrationRuntime(): IntegrationRuntime {
	if (!cachedRuntime) {
		const config = getConfig();
		cachedRuntime = createIntegrationRuntime(config, getDbPool(config));
	}
	return cachedRuntime;
}

export function resetIntegrationRuntimeForTests(): void {
	cachedRuntime = undefined;
}
