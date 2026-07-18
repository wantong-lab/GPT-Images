import type { RequestHandler } from './$types';

import { z } from 'zod';

import { errorResponse } from '$lib/server/errors';
import { SETUP_SESSION_COOKIE } from '$lib/server/integration/cookies';
import { mapSetupError } from '$lib/server/integration/http';
import { getIntegrationRuntime } from '$lib/server/integration/runtime';
import {
	assertNoQuery,
	promotionProgressBody,
	restrictedJson
} from '$lib/server/integration/routes';

export const GET: RequestHandler = async ({ cookies, locals, params, url }) => {
	try {
		assertNoQuery(url);
		const promotionId = z.uuid().parse(params.promotion_id);
		const progress = await getIntegrationRuntime().service.getSetupPromotion({
			promotionId,
			sessionToken: cookies.get(SETUP_SESSION_COOKIE)
		});
		return restrictedJson(promotionProgressBody(progress));
	} catch (error) {
		return errorResponse(mapSetupError(error), locals.requestId);
	}
};
