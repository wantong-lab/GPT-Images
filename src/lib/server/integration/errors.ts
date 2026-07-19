export type IntegrationStateErrorCode =
	| 'candidate_offer_conflict'
	| 'candidate_offer_expired'
	| 'candidate_version_conflict'
	| 'invalid_credential'
	| 'invalid_session'
	| 'pairing_bundle_already_viewed'
	| 'pairing_service_unavailable'
	| 'promotion_conflict'
	| 'promotion_expired'
	| 'promotion_not_ready'
	| 'recovery_unavailable'
	| 'setup_closed';

export class IntegrationStateError extends Error {
	constructor(readonly code: IntegrationStateErrorCode) {
		super('Integration state operation was rejected');
		this.name = 'IntegrationStateError';
	}
}
