import * as z from 'zod';

import { USER_ROLES } from '../auth/roles';
import { isSafeExternalText } from '../security/sensitive-text';
import { validatePublicOrigin } from '../security/urls';
import { HmacClientError, HmacHttpError, type NewApiHmacClient } from './hmac-client';

const INTERNAL_ROOT = '/api/image-internal/v1';
const OPAQUE_VALUE = /^[A-Za-z0-9_-]{43,256}$/;
const SESSION_BINDING_VALUE = /^[A-Za-z0-9_-]{43,128}$/;
const LOGIN_REJECTION_STATUSES = new Set([401, 403]);
const USER_REJECTION_STATUSES = new Set([403]);

const newApiUserSchema = z.strictObject({
	id: z.number().int().safe().positive(),
	role: z.union([z.literal(USER_ROLES.USER), z.literal(USER_ROLES.ADMIN), z.literal(USER_ROLES.SUPER_ADMIN)]),
	status: z.number().int(),
	username: z.string().trim().min(1).max(255).refine(isSafeExternalText)
});

const exchangeSchema = z.strictObject({
	issued_at: z.iso.datetime({ offset: true }),
	session_binding: z.string(),
	user: newApiUserSchema
});
const verificationSchema = z.discriminatedUnion('active', [
	z.strictObject({ active: z.literal(false) }),
	z.strictObject({ active: z.literal(true), user: newApiUserSchema })
]);
const prepareSchema = z.strictObject({ authorize_url: z.url() });

export type NewApiUser = z.infer<typeof newApiUserSchema>;

export interface NewApiSsoIdentity {
	issuedAt: Date;
	sessionBinding: string;
	user: NewApiUser;
}

export class NewApiIdentityRejectedError extends Error {
	constructor() {
		super('New API rejected the user identity');
		this.name = 'NewApiIdentityRejectedError';
	}
}

export class NewApiSessionBindingRejectedError extends Error {
	constructor() {
		super('New API rejected the session binding');
		this.name = 'NewApiSessionBindingRejectedError';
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

export function isValidNewApiSessionBinding(value: string): boolean {
	if (!SESSION_BINDING_VALUE.test(value)) return false;
	const decoded = Buffer.from(value, 'base64url');
	try {
		return decoded.byteLength >= 32 && decoded.toString('base64url') === value;
	} finally {
		decoded.fill(0);
	}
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
		identityRejectionStatuses: ReadonlySet<number> = LOGIN_REJECTION_STATUSES,
		identityRejection: () => Error = () => new NewApiIdentityRejectedError()
	): Promise<unknown> {
		try {
			return await this.hmac.postJson(path, payload);
		} catch (error) {
			if (error instanceof HmacHttpError && identityRejectionStatuses.has(error.status)) {
				throw identityRejection();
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

	async exchangeSso(ticket: string, state: string): Promise<NewApiSsoIdentity> {
		assertOpaque(ticket);
		assertOpaque(state);
		const response = exchangeSchema.safeParse(
			await this.#post(`${INTERNAL_ROOT}/sso/exchange`, { state, ticket })
		);
		if (
			!response.success ||
			response.data.user.status !== 1 ||
			!isValidNewApiSessionBinding(response.data.session_binding)
		) {
			throw new NewApiUnavailableError();
		}
		return {
			issuedAt: new Date(response.data.issued_at),
			sessionBinding: response.data.session_binding,
			user: response.data.user
		};
	}

	async verifyUser(userId: number, sessionBinding: string): Promise<NewApiUser> {
		if (!Number.isSafeInteger(userId) || userId <= 0 || !isValidNewApiSessionBinding(sessionBinding)) {
			throw new NewApiUnavailableError();
		}
		const response = verificationSchema.safeParse(
			await this.#post(
				`${INTERNAL_ROOT}/users/verify`,
				{ session_binding: sessionBinding, user_id: userId },
				USER_REJECTION_STATUSES,
				() => new NewApiSessionBindingRejectedError()
			)
		);
		if (!response.success) throw new NewApiUnavailableError();
		if (!response.data.active) throw new NewApiIdentityRejectedError();
		if (response.data.user.id !== userId || response.data.user.status !== 1) {
			throw new NewApiUnavailableError();
		}
		return response.data.user;
	}
}
