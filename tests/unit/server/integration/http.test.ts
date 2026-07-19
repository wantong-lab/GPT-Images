import { describe, expect, it } from 'vitest';

import { normalizePublicError } from '../../../../src/lib/server/errors';
import { IntegrationStateError } from '../../../../src/lib/server/integration/errors';
import { mapSetupError } from '../../../../src/lib/server/integration/http';

describe('integration error mapping', () => {
	it('returns a stable 410 for a newly received expired candidate offer', () => {
		const mapped = mapSetupError(new IntegrationStateError('candidate_offer_expired'));

		expect(normalizePublicError(mapped)).toEqual({
			code: 'CANDIDATE_OFFER_EXPIRED',
			details: {},
			message: 'New API 配对候选已过期，请重新保存配置。',
			status: 410
		});
	});
});
