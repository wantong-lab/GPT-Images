import { AppError } from '../errors';
import { IntegrationStateError } from './errors';

export function mapSetupError(error: unknown): unknown {
	if (!(error instanceof IntegrationStateError)) return error;
	switch (error.code) {
		case 'candidate_offer_expired':
			return new AppError('CANDIDATE_OFFER_EXPIRED', '', 410);
		case 'candidate_offer_conflict':
		case 'candidate_version_conflict':
		case 'promotion_conflict':
			return new AppError('INTEGRATION_CONFLICT', '', 409);
		case 'promotion_expired':
		case 'promotion_not_ready':
			return new AppError('INTEGRATION_CONFLICT', '', 409);
		case 'invalid_credential':
		case 'invalid_session':
			return new AppError('SETUP_AUTHENTICATION_REQUIRED', '', 401);
		case 'pairing_bundle_already_viewed':
			return new AppError('PAIRING_BUNDLE_ALREADY_VIEWED', '', 410);
		case 'pairing_service_unavailable':
			return new AppError('PAIRING_SERVICE_UNAVAILABLE', '', 503);
		case 'setup_closed':
			return new AppError('SETUP_CLOSED', '', 410);
		case 'recovery_unavailable':
			return new AppError('RECOVERY_UNAVAILABLE', '', 409);
	}
}

export function mapRecoveryError(error: unknown): unknown {
	if (!(error instanceof IntegrationStateError)) return error;
	switch (error.code) {
		case 'candidate_offer_expired':
			return new AppError('CANDIDATE_OFFER_EXPIRED', '', 410);
		case 'candidate_offer_conflict':
		case 'candidate_version_conflict':
		case 'promotion_conflict':
			return new AppError('INTEGRATION_CONFLICT', '', 409);
		case 'promotion_expired':
		case 'promotion_not_ready':
			return new AppError('INTEGRATION_CONFLICT', '', 409);
		case 'invalid_credential':
		case 'invalid_session':
			return new AppError('RECOVERY_AUTHENTICATION_REQUIRED', '', 401);
		case 'pairing_bundle_already_viewed':
			return new AppError('RECOVERY_UNAVAILABLE', '', 409);
		case 'pairing_service_unavailable':
			return new AppError('PAIRING_SERVICE_UNAVAILABLE', '', 503);
		case 'recovery_unavailable':
		case 'setup_closed':
			return new AppError('RECOVERY_UNAVAILABLE', '', 409);
	}
}
