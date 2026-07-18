import type { RequestHandler } from './$types';

import { AppError, errorResponse } from '$lib/server/errors';
import { mapSetupError } from '$lib/server/integration/http';
import { candidateOfferSchema } from '$lib/server/integration/protocol';
import { getIntegrationRuntime } from '$lib/server/integration/runtime';
import { restrictedJson } from '$lib/server/integration/routes';
import {
	IntegrationAuthenticationError,
	readBoundedIntegrationBody
} from '$lib/server/integration/request-auth';

const PATH = '/api/v1/integration/candidate-offers';

export const POST: RequestHandler = async ({ locals, request, url }) => {
	let body: Uint8Array | undefined;
	try {
		if ([...url.searchParams].length !== 0) throw new AppError('INVALID_REQUEST', '', 400);
		if (request.headers.get('Content-Type')?.split(';', 1)[0]?.trim() !== 'application/json') {
			throw new AppError('INVALID_REQUEST', '', 400);
		}
		const runtime = getIntegrationRuntime();
		if (!runtime.authenticator) throw new AppError('AUTH_SERVICE_UNAVAILABLE', '', 503);
		body = await readBoundedIntegrationBody(request);
		const authenticated = await runtime.authenticator.verify(request, body, PATH);
		if (authenticated.kind !== 'candidate-offer') {
			throw new AppError('AUTHENTICATION_REQUIRED', '', 401);
		}
		let decoded: unknown;
		try {
			decoded = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)) as unknown;
		} catch {
			throw new AppError('INVALID_REQUEST', '', 400);
		}
			await runtime.service.receiveCandidateOffer(
				decoded,
				authenticated.version,
				locals.requestId
			);
			const offer = candidateOfferSchema.safeParse(decoded);
			if (!offer.success) throw new AppError('INVALID_REQUEST', '', 400);
			// The offer ID is already globally unique and durably bound to the exact
			// manifest digest, so it is also the stable idempotent delivery receipt.
			return restrictedJson({ receipt_id: offer.data.offer_id }, { status: 202 });
	} catch (error) {
		if (error instanceof IntegrationAuthenticationError) {
			return errorResponse(
				new AppError(
					error.unavailable ? 'AUTH_SERVICE_UNAVAILABLE' : 'AUTHENTICATION_REQUIRED',
					'',
					error.unavailable ? 503 : 401
				),
				locals.requestId
			);
		}
		return errorResponse(mapSetupError(error), locals.requestId);
	} finally {
		body?.fill(0);
	}
};
