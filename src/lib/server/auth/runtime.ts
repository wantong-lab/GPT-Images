import type { Pool } from 'pg';

import { getConfig, type AppConfig } from '../config';
import { getDbPool } from '../db';
import { NewApiHmacClient } from '../new-api/hmac-client';
import {
	type NewApiSsoIdentity,
	NewApiUnavailableError,
	NewApiWebClient,
	type NewApiUser
} from '../new-api/web-client';
import { IntegrationRepository } from '../integration/repository';
import { validateInternalBaseUrl } from '../security/urls';
import { SessionRepository } from './session-repository';
import { SessionService, type NewApiUserVerifier } from './session-service';
import { SsoService, type NewApiSsoClient } from './sso-service';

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

class ManagedNewApiClient implements NewApiUserVerifier, NewApiSsoClient {
	constructor(
		private readonly integration: IntegrationRepository,
		private readonly secretFile: string
	) {}

	async #client(): Promise<NewApiWebClient> {
		const configured = await this.integration.getCurrentConfiguration();
		if (!configured || configured.availability !== 'available') throw new NewApiUnavailableError();
		let baseUrl: string;
		try {
			baseUrl = validateInternalBaseUrl(configured.webUrl);
		} catch {
			throw new NewApiUnavailableError();
		}
		return new NewApiWebClient(
			new NewApiHmacClient({
				baseUrl,
				revision: configured.revision,
				secretFile: this.secretFile,
				service: 'web'
			})
		);
	}

	async prepareSso(request: string, state: string): Promise<string> {
		return (await this.#client()).prepareSso(request, state);
	}

	async exchangeSso(ticket: string, state: string): Promise<NewApiSsoIdentity> {
		return (await this.#client()).exchangeSso(ticket, state);
	}

	async verifyUser(userId: number, sessionBinding: string): Promise<NewApiUser> {
		return (await this.#client()).verifyUser(userId, sessionBinding);
	}
}

let cachedRuntime: AuthRuntime | undefined;

export function createAuthRuntime(config: AppConfig, pool: Pool): AuthRuntime {
	if (!config.appOrigin || !config.imageSsoHmacFile) {
		throw new AuthConfigurationError();
	}

	const repository = new SessionRepository(pool);
	const managedClient = new ManagedNewApiClient(
		new IntegrationRepository(pool),
		config.imageSsoHmacFile
	);
	const sessions = new SessionService(
		repository,
		managedClient
	);

	return {
		config,
		repository,
		sessions,
		sso: new SsoService(managedClient, sessions)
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
