import type { Handle, HandleServerError } from '@sveltejs/kit';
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

export const handle: Handle = async ({ event, resolve }) => {
	const requestId = requestIdFromHeader(event.request.headers.get(REQUEST_ID_HEADER));
	event.locals.requestId = requestId;

	const response = await resolve(event);
	applySecurityHeaders(response, requestId);
	return response;
};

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
