import { AppError } from '../errors';
import type { AuthenticatedRequestAuth, RequestAuth, UserRole } from './types';

export const USER_ROLES = {
	ADMIN: 10,
	SUPER_ADMIN: 100,
	USER: 1
} as const;

export function isUserRole(value: number): value is UserRole {
	return value === USER_ROLES.USER || value === USER_ROLES.ADMIN || value === USER_ROLES.SUPER_ADMIN;
}

export function requireAuthenticated(auth: RequestAuth): AuthenticatedRequestAuth {
	if (auth.kind === 'unavailable') {
		throw new AppError('AUTH_SERVICE_UNAVAILABLE', '身份服务暂时不可用。', 503);
	}
	if (auth.kind !== 'authenticated') {
		throw new AppError('AUTHENTICATION_REQUIRED', '请先登录。', 401);
	}
	return auth;
}

export function requireRole(auth: RequestAuth, minimumRole: UserRole): AuthenticatedRequestAuth {
	const authenticated = requireAuthenticated(auth);
	if (authenticated.user.role < minimumRole) {
		throw new AppError('FORBIDDEN', '当前账户无权执行此操作。', 403);
	}
	return authenticated;
}

export function requireAdmin(auth: RequestAuth): AuthenticatedRequestAuth {
	return requireRole(auth, USER_ROLES.ADMIN);
}

export function requireSuperAdmin(auth: RequestAuth): AuthenticatedRequestAuth {
	return requireRole(auth, USER_ROLES.SUPER_ADMIN);
}
