import { json } from '@sveltejs/kit';

export type PublicErrorDetails = Record<string, unknown>;

export class AppError extends Error {
	readonly code: string;
	readonly details: PublicErrorDetails;
	readonly status: number;

	constructor(
		code: string,
		message: string,
		status = 500,
		details: PublicErrorDetails = {},
		options?: ErrorOptions
	) {
		super(message, options);
		this.name = 'AppError';
		this.code = code;
		this.details = details;
		this.status = status;
	}
}

export interface PublicError {
	code: string;
	details: PublicErrorDetails;
	message: string;
	request_id: string;
}

export function normalizePublicError(error: unknown): Omit<PublicError, 'request_id'> & { status: number } {
	if (error instanceof AppError) {
		return {
			code: error.code,
			details: error.details,
			message: error.message,
			status: error.status
		};
	}

	return {
		code: 'INTERNAL_ERROR',
		details: {},
		message: '服务器暂时无法处理请求。',
		status: 500
	};
}

export function errorResponse(error: unknown, requestId: string): Response {
	const normalized = normalizePublicError(error);

	return json(
		{
			error: {
				code: normalized.code,
				details: normalized.details,
				message: normalized.message,
				request_id: requestId
			}
		},
		{
			headers: {
				'Cache-Control': 'no-store',
				'X-Request-Id': requestId
			},
			status: normalized.status
		}
	);
}
