import { randomBytes } from 'node:crypto';

import type { NewApiSsoIdentity } from '../new-api/web-client';
import { constantTimeTokenEqual } from './csrf';
import type { SessionService } from './session-service';
import type { CreatedSession } from './types';

const OPAQUE_VALUE = /^[A-Za-z0-9_-]{43,256}$/;

export class SsoInputError extends Error {
	constructor() {
		super('SSO input is invalid');
		this.name = 'SsoInputError';
	}
}

export interface NewApiSsoClient {
	exchangeSso(ticket: string, state: string): Promise<NewApiSsoIdentity>;
	prepareSso(request: string, state: string): Promise<string>;
}

function requireOpaque(value: string | null): string {
	if (!value || !OPAQUE_VALUE.test(value)) throw new SsoInputError();
	return value;
}

export class SsoService {
	constructor(
		private readonly newApi: NewApiSsoClient,
		private readonly sessions: SessionService,
		private readonly stateFactory: () => string = () => randomBytes(32).toString('base64url')
	) {}

	async start(requestValue: string | null): Promise<{ authorizeUrl: string; state: string }> {
		const request = requireOpaque(requestValue);
		const state = this.stateFactory();
		if (!OPAQUE_VALUE.test(state)) throw new SsoInputError();
		return { authorizeUrl: await this.newApi.prepareSso(request, state), state };
	}

	async callback(
		ticketValue: string | null,
		stateValue: string | null,
		stateCookie: string | undefined
	): Promise<CreatedSession> {
		const ticket = requireOpaque(ticketValue);
		const state = requireOpaque(stateValue);
		if (!stateCookie || !constantTimeTokenEqual(state, stateCookie)) throw new SsoInputError();
		const identity = await this.newApi.exchangeSso(ticket, state);
		return this.sessions.create(identity);
	}
}
