import * as z from 'zod';

import { USER_ROLES } from '../auth/roles';
import { validatePublicOrigin } from '../security/urls';
import { HmacClientError, HmacHttpError, type NewApiHmacClient } from './hmac-client';

const INTERNAL_ROOT = '/api/image-internal/v1';
const OPAQUE_VALUE = /^[A-Za-z0-9_-]{43,256}$/;
const LOGIN_REJECTION_STATUSES = new Set([401, 403]);
const USER_REJECTION_STATUSES = new Set([403]);

const newApiUserSchema = z.strictObject({
	id: z.number().int().safe().positive(),
	role: z.union([z.literal(USER_ROLES.USER), z.literal(USER_ROLES.ADMIN), z.literal(USER_ROLES.SUPER_ADMIN)]),
	status: z.number().int(),
	username: z.string().trim().min(1).max(255)
});

const userEnvelopeSchema = z.strictObject({ user: newApiUserSchema });
const exchangeSchema = userEnvelopeSchema.extend({ issued_at: z.iso.datetime({ offset: true }) });
const prepareSchema = z.strictObject({ authorize_url: z.url() });

export type NewApiUser = z.infer<typeof newApiUserSchema>;

export class NewApiIdentityRejectedError extends Error {
	constructor() {
		super('New API rejected the user identity');
		this.name = 'NewApiIdentityRejectedError';
	}
}

export class NewApiUnavailableError extends Error {
	constructor() {
		super('New API identity service is unavailable');
		this.name = 'NewApiUnavailableError';
	}
}

function assertOpaque(value: string): void {
	if (!OPAQUE_VALUE.test(value)) throw new NewApiIdentityRejectedError();
}

function assertActiveUser(user: NewApiUser): NewApiUser {
	if (user.status !== 1) throw new NewApiIdentityRejectedError();
	return user;
}

function validateAuthorizeUrl(value: string, request: string, state: string): string {
	let parsed: URL;
	try {
		parsed = new URL(value);
		validatePublicOrigin(parsed.origin);
	} catch {
		throw new NewApiUnavailableError();
	}

	if (parsed.username || parsed.password || parsed.pathname !== '/api/image-sso/authorize' || parsed.hash) {
		throw new NewApiUnavailableError();
	}
	const entries = [...parsed.searchParams.entries()];
	if (
		entries.length !== 2 ||
		parsed.searchParams.get('request') !== request ||
		parsed.searchParams.get('state') !== state
	) {
		throw new NewApiUnavailableError();
	}
	return parsed.toString();
}

export class NewApiWebClient {
	constructor(private readonly hmac: NewApiHmacClient) {}

	async #post(
		path: string,
		payload: unknown,
		identityRejectionStatuses: ReadonlySet<number> = LOGIN_REJECTION_STATUSES
	): Promise<unknown> {
		try {
			return await this.hmac.postJson(path, payload);
		} catch (error) {
			if (error instanceof HmacHttpError && identityRejectionStatuses.has(error.status)) {
				throw new NewApiIdentityRejectedError();
			}
			if (error instanceof HmacClientError || error instanceof Error) {
				throw new NewApiUnavailableError();
			}
			throw error;
		}
	}

	async prepareSso(request: string, state: string): Promise<string> {
		assertOpaque(request);
		assertOpaque(state);
		const stateHash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(state));
		const response = prepareSchema.safeParse(
			await this.#post(`${INTERNAL_ROOT}/sso/prepare`, {
				request,
				state,
				state_hash: Buffer.from(stateHash).toString('hex')
			})
		);
		if (!response.success) throw new NewApiUnavailableError();
		return validateAuthorizeUrl(response.data.authorize_url, request, state);
	}

	async exchangeSso(ticket: string, state: string): Promise<NewApiUser> {
		assertOpaque(ticket);
		assertOpaque(state);
		const response = exchangeSchema.safeParse(
			await this.#post(`${INTERNAL_ROOT}/sso/exchange`, { state, ticket })
		);
		if (!response.success) throw new NewApiUnavailableError();
		return assertActiveUser(response.data.user);
	}

	async verifyUser(userId: number): Promise<NewApiUser> {
		if (!Number.isSafeInteger(userId) || userId <= 0) throw new NewApiIdentityRejectedError();
		const response = userEnvelopeSchema.safeParse(
			await this.#post(`${INTERNAL_ROOT}/users/verify`, { user_id: userId }, USER_REJECTION_STATUSES)
		);
		if (!response.success || response.data.user.id !== userId) {
			throw new NewApiIdentityRejectedError();
		}
		return assertActiveUser(response.data.user);
	}
}
