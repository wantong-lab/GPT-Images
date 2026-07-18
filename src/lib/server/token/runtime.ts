import type { Pool } from 'pg';

import { getConfig, type AppConfig } from '../config';
import { getDbPool } from '../db';
import { AppError } from '../errors';
import { NewApiHmacClient } from '../new-api/hmac-client';
import {
	NewApiTokenClient,
	NewApiTokenUnavailableError
} from '../new-api/token-client';
import { validateInternalBaseUrl } from '../security/urls';
import { TokenRepository } from './repository';
import { TokenService, type TokenClientProvider } from './service';

export class TokenRuntimeConfigurationError extends AppError {
	constructor() {
		super('TOKEN_SERVICE_UNAVAILABLE', '密钥服务暂时不可用。', 503);
		this.name = 'TokenRuntimeConfigurationError';
	}
}

class ManagedTokenClientProvider implements TokenClientProvider {
	constructor(
		private readonly repository: TokenRepository,
		private readonly secretFile: string
	) {}

	async create(): Promise<NewApiTokenClient> {
		try {
			const configured = await this.repository.getNewApiWebConfiguration();
			if (!configured) throw new NewApiTokenUnavailableError();
			const baseUrl = validateInternalBaseUrl(configured.url);
			return new NewApiTokenClient(
				new NewApiHmacClient({
					baseUrl,
					revision: configured.revision,
					secretFile: this.secretFile,
					service: 'web'
				})
			);
		} catch (error) {
			if (error instanceof NewApiTokenUnavailableError) throw error;
			throw new NewApiTokenUnavailableError();
		}
	}
}

export interface TokenRuntime {
	repository: TokenRepository;
	service: TokenService;
}

let cachedRuntime: TokenRuntime | undefined;

export function createTokenRuntime(config: AppConfig, pool: Pool): TokenRuntime {
	if (!config.imageSsoHmacFile) throw new TokenRuntimeConfigurationError();
	const repository = new TokenRepository(pool);
	return {
		repository,
		service: new TokenService(
			new ManagedTokenClientProvider(repository, config.imageSsoHmacFile),
			repository
		)
	};
}

export function getTokenRuntime(): TokenRuntime {
	if (!cachedRuntime) {
		const config = getConfig();
		if (!config.databaseUrl) throw new TokenRuntimeConfigurationError();
		cachedRuntime = createTokenRuntime(config, getDbPool(config));
	}
	return cachedRuntime;
}

export function resetTokenRuntimeForTests(): void {
	cachedRuntime = undefined;
}
