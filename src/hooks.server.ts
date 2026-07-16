import type { Handle, HandleServerError } from '@sveltejs/kit';
import { clearSessionCookie, SESSION_COOKIE, setSessionCookie } from '$lib/server/auth/cookies';
import { getAuthRuntime } from '$lib/server/auth/runtime';
import type { RequestAuth } from '$lib/server/auth/types';
import { logger, serializeError } from '$lib/server/logger';

const REQUEST_ID_HEADER = 'x-request-id';
const VALID_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

function requestIdFromHeader(value: string | null): string {
	return value && VALID_REQUEST_ID.test(value) ? value : crypto.randomUUID();
}

function applySecurityHeaders(response: Response, requestId: string): void {
	response.headers.set('Cross-Origin-Opener-Policy', 'same-origin');
	response.headers.set('Permissions-Policy', 'camera=(), geolocation=(), microphone=()');
	response.headers.set('Referrer-Policy', 'no-referrer');
	response.headers.set('X-Content-Type-Options', 'nosniff');
	response.headers.set('X-Frame-Options', 'DENY');
	response.headers.set('X-Request-Id', requestId);
}

export type AuthLoader = (sessionToken: string | undefined) => Promise<RequestAuth>;

const defaultAuthLoader: AuthLoader = (sessionToken) =>
	sessionToken
		? getAuthRuntime().sessions.authenticate(sessionToken)
		: Promise.resolve({ clearCookie: false, kind: 'anonymous' });

export function createHandle(authLoader: AuthLoader = defaultAuthLoader): Handle {
	return async ({ event, resolve }) => {
		const requestId = requestIdFromHeader(event.request.headers.get(REQUEST_ID_HEADER));
		event.locals.requestId = requestId;
		event.locals.auth = { clearCookie: false, kind: 'anonymous' };

		if (!event.url.pathname.startsWith('/health/')) {
			const sessionToken = event.cookies.get(SESSION_COOKIE);
			try {
				event.locals.auth = await authLoader(sessionToken);
			} catch (error) {
				logger.warn(
					{ err: serializeError(error), path: event.url.pathname, request_id: requestId },
					'Authentication lookup failed'
				);
				event.locals.auth = { kind: 'unavailable' };
			}

			if (event.locals.auth.kind === 'anonymous' && event.locals.auth.clearCookie) {
				clearSessionCookie(event.cookies);
			} else if (
				event.locals.auth.kind === 'authenticated' &&
				event.locals.auth.refreshCookie &&
				sessionToken
			) {
				setSessionCookie(event.cookies, sessionToken, event.locals.auth.sessionExpiresAt);
			}
		}

		const response = await resolve(event);
		applySecurityHeaders(response, requestId);
		return response;
	};
}

export const handle: Handle = createHandle();

export const handleError: HandleServerError = ({ error, event, status }) => {
	const requestId = event.locals.requestId || crypto.randomUUID();
	logger.error(
		{
			err: serializeError(error),
			method: event.request.method,
			path: event.url.pathname,
			request_id: requestId,
			status
		},
		'SvelteKit request error'
	);

	return {
		code: 'INTERNAL_ERROR',
		details: {},
		message: status === 404 ? '请求的资源不存在。' : '服务器暂时无法处理请求。',
		request_id: requestId
	};
};
