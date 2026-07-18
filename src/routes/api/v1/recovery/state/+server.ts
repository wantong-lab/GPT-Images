import type { RequestHandler } from './$types';

import { errorResponse } from '$lib/server/errors';
import { RECOVERY_SESSION_COOKIE } from '$lib/server/integration/cookies';
import { mapRecoveryError } from '$lib/server/integration/http';
import { getIntegrationRuntime } from '$lib/server/integration/runtime';
import { assertNoQuery, restrictedJson } from '$lib/server/integration/routes';

export const GET: RequestHandler = async ({ cookies, locals, url }) => {
	try {
		assertNoQuery(url);
		const state = await getIntegrationRuntime().service.getRecoveryState(
			cookies.get(RECOVERY_SESSION_COOKIE)
		);
		return restrictedJson({
			address_draft: state.addressDraft
				? {
						new_api_public_url: state.addressDraft.publicUrl,
						new_api_web_url: state.addressDraft.webUrl,
						new_api_worker_url: state.addressDraft.workerUrl,
						version: state.addressDraft.version
					}
				: null,
			availability: state.availability,
			break_glass_phase: state.breakGlassPhase,
			current_revision: state.currentRevision
		});
	} catch (error) {
		return errorResponse(mapRecoveryError(error), locals.requestId);
	}
};
