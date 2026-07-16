import type { Pool } from 'pg';

import { getConfig, type AppConfig } from '../config';
import { getDbPool } from '../db';
import { NewApiHmacClient } from '../new-api/hmac-client';
import {
	NewApiUnavailableError,
	NewApiWebClient,
	type NewApiUser
} from '../new-api/web-client';
import { validateInternalBaseUrl } from '../security/urls';
import { SessionRepository } from './session-repository';
import { SessionService, type NewApiUserVerifier } from './session-service';
import { SsoService } from './sso-service';

export class AuthConfigurationError extends Error {
	constructor() {
		super('Authentication service is not configured');
		this.name = 'AuthConfigurationError';
	}
}

export interface AuthRuntime {
	config: AppConfig;
	repository: SessionRepository;
	sessions: SessionService;
	sso: SsoService;
}

class ManagedNewApiVerifier implements NewApiUserVerifier {
	constructor(
		private readonly repository: SessionRepository,
		private readonly secretFile: string,
		private readonly bootstrapBaseUrl: string
	) {}

	async verifyUser(userId: number, sessionBinding: string): Promise<NewApiUser> {
		const configuredUrl =
			(await this.repository.getSetting('new_api_internal_url')) ?? this.bootstrapBaseUrl;
		let baseUrl: string;
		try {
			baseUrl = validateInternalBaseUrl(configuredUrl);
		} catch {
			throw new NewApiUnavailableError();
		}
		return new NewApiWebClient(
			new NewApiHmacClient({ baseUrl, secretFile: this.secretFile, service: 'web' })
		).verifyUser(userId, sessionBinding);
	}
}

let cachedRuntime: AuthRuntime | undefined;

export function createAuthRuntime(config: AppConfig, pool: Pool): AuthRuntime {
	if (
		!config.appOrigin ||
		!config.imageSsoHmacFile ||
		!config.newApiBootstrapInternalUrl
	) {
		throw new AuthConfigurationError();
	}

	const repository = new SessionRepository(pool);
	const sessions = new SessionService(
		repository,
		new ManagedNewApiVerifier(
			repository,
			config.imageSsoHmacFile,
			config.newApiBootstrapInternalUrl
		)
	);
	const bootstrapClient = new NewApiWebClient(
		new NewApiHmacClient({
			baseUrl: config.newApiBootstrapInternalUrl,
			secretFile: config.imageSsoHmacFile,
			service: 'web'
		})
	);

	return {
		config,
		repository,
		sessions,
		sso: new SsoService(bootstrapClient, sessions)
	};
}

export function getAuthRuntime(): AuthRuntime {
	if (!cachedRuntime) {
		const config = getConfig();
		if (!config.databaseUrl) throw new AuthConfigurationError();
		cachedRuntime = createAuthRuntime(config, getDbPool(config));
	}
	return cachedRuntime;
}

export function resetAuthRuntimeForTests(): void {
	cachedRuntime = undefined;
}
