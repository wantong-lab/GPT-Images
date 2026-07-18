import { createHmac } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
	candidateOfferDigest,
	canonicalIntegrationRequest,
	integrationCandidateDigest,
	type CandidateOfferWire
} from '$lib/server/integration/protocol';

describe('integration promotion protocol', () => {
	it('produces stable offer and cross-system candidate digests', () => {
		const offer: CandidateOfferWire = {
			candidate_phase: 'draft',
			expected_current_revision: null,
			expires_at: '2026-07-18T10:10:00.000Z',
			new_api_candidate_version: 7,
			new_api_installation_id: 'a14cb66d-347e-48ba-9cb9-869c66dd78b4',
			offer_id: '4aba01ad-2e07-4bef-8032-20e6d05f6765',
			protocol_version: 1,
			svelte_public_url: 'https://images.example.com',
			web_key_fingerprint: 'a'.repeat(64),
			worker_key_fingerprint: 'b'.repeat(64)
		};
		expect(candidateOfferDigest(offer)).toBe(candidateOfferDigest({ ...offer }));
		expect(candidateOfferDigest({ ...offer, new_api_candidate_version: 8 })).not.toBe(
			candidateOfferDigest(offer)
		);

		const digest = integrationCandidateDigest({
			expectedCurrentRevision: null,
			imageCandidateVersion: 3,
			imageInstallationId: 'd58ebd1d-5530-4e53-b502-34a6e6737038',
			newApiCandidateVersion: offer.new_api_candidate_version,
			newApiInstallationId: offer.new_api_installation_id,
			newApiPublicUrl: 'https://new-api.example.com',
			newApiWebUrl: 'http://10.20.30.40:3000',
			newApiWorkerUrl: 'http://10.20.30.41:3000',
			revision: 1,
			sveltePublicUrl: offer.svelte_public_url,
			webKeyFingerprint: offer.web_key_fingerprint,
			workerKeyFingerprint: offer.worker_key_fingerprint
		});
		expect(digest).toBe('77649c149c9475dba1f88051a1afbb9fc58cada484cdd71d1ef719de3fc9d767');
		expect(
			integrationCandidateDigest({
				expectedCurrentRevision: null,
				imageCandidateVersion: 3,
				imageInstallationId: 'd58ebd1d-5530-4e53-b502-34a6e6737038',
				newApiCandidateVersion: offer.new_api_candidate_version,
				newApiInstallationId: offer.new_api_installation_id,
				newApiPublicUrl: 'https://new-api.example.com',
				newApiWebUrl: 'http://10.20.30.40:3000',
				newApiWorkerUrl: 'http://10.20.30.99:3000',
				revision: 1,
				sveltePublicUrl: offer.svelte_public_url,
				webKeyFingerprint: offer.web_key_fingerprint,
				workerKeyFingerprint: offer.worker_key_fingerprint
			})
		).not.toBe(digest);
	});

	it('binds the shared revision into the canonical HMAC request', () => {
		const body = Buffer.from('{"promotion_id":"example"}');
		const canonical = canonicalIntegrationRequest(
			'POST',
			'/api/image-internal/v1/integration/prepare',
			1_752_836_400,
			'n'.repeat(43),
			9,
			body
		);
		expect(canonical.split('\n')).toHaveLength(6);
		expect(canonical.split('\n')[4]).toBe('9');
		expect(createHmac('sha256', 'secret').update(canonical).digest('hex')).not.toBe(
			createHmac('sha256', 'secret')
				.update(canonical.replace('\n9\n', '\n10\n'))
				.digest('hex')
		);
	});
});
