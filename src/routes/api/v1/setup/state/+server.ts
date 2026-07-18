import type { RequestHandler } from './$types';

import { errorResponse } from '$lib/server/errors';
import { SETUP_SESSION_COOKIE } from '$lib/server/integration/cookies';
import { mapSetupError } from '$lib/server/integration/http';
import { getIntegrationRuntime } from '$lib/server/integration/runtime';
import { assertNoQuery, restrictedJson } from '$lib/server/integration/routes';

export const GET: RequestHandler = async ({ cookies, locals, url }) => {
	try {
		assertNoQuery(url);
		const state = await getIntegrationRuntime().service.getSetupState(
			cookies.get(SETUP_SESSION_COOKIE)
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
			candidate_phase: state.candidatePhase,
			current_revision: state.currentRevision,
			lifecycle: state.lifecycle,
			setup_open: state.setupOpen
		});
	} catch (error) {
		return errorResponse(mapSetupError(error), locals.requestId);
	}
};
