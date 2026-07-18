import { json } from '@sveltejs/kit';

import { getConfig } from '../config';
import { AppError } from '../errors';
import type { PromotionProgress } from './coordinator';

export const RESTRICTED_RESPONSE_HEADERS = Object.freeze({
	'Cache-Control': 'no-store',
	'Referrer-Policy': 'no-referrer'
});

export function restrictedJson(body: unknown, init: ResponseInit = {}): Response {
	return json(body, {
		...init,
		headers: { ...RESTRICTED_RESPONSE_HEADERS, ...init.headers }
	});
}

export function requireApplicationOrigin(): string {
	const origin = getConfig().appOrigin;
	if (!origin) throw new AppError('AUTH_SERVICE_UNAVAILABLE', '', 503);
	return origin;
}

export function assertNoQuery(url: URL): void {
	if ([...url.searchParams].length !== 0) throw new AppError('INVALID_REQUEST', '', 400);
}

export function promotionProgressBody(progress: PromotionProgress): Record<string, unknown> {
	return {
		integration_revision: progress.revision,
		phase: progress.phase,
		probes: progress.probes,
		promotion_id: progress.promotionId
	};
}
