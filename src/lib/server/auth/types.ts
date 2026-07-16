export type UserRole = 1 | 10 | 100;

export interface AuthUser {
	id: string;
	newApiUserId: number;
	role: UserRole;
	username: string;
}

export interface AuthStorageSummary {
	quotaBytes: number | null;
	reservedBytes: number;
	resultBytes: number;
	temporaryBytes: number;
	unlimited: boolean;
}

export interface AnonymousRequestAuth {
	clearCookie: boolean;
	kind: 'anonymous';
}

export interface AuthenticatedRequestAuth {
	csrfToken: string;
	kind: 'authenticated';
	refreshCookie: boolean;
	sessionExpiresAt: Date;
	sessionId: string;
	storage: AuthStorageSummary;
	user: AuthUser;
}

export interface UnavailableRequestAuth {
	kind: 'unavailable';
}

export type RequestAuth =
	| AnonymousRequestAuth
	| AuthenticatedRequestAuth
	| UnavailableRequestAuth;

export interface CreatedSession {
	auth: AuthenticatedRequestAuth;
	token: string;
}
