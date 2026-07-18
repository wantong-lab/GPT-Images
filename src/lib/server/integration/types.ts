export type BootstrapStatus = 'ready' | 'reconciling' | 'setup_required';
export type IntegrationLifecycle = 'paired' | 'unconfigured';

export interface IntegrationAddressDraft {
	publicUrl: string;
	version: number;
	webUrl: string;
	workerUrl: string;
}

export interface IntegrationControlState {
	availability: 'available' | 'unavailable' | 'unknown';
	breakGlassPhase: 'authenticated' | 'consumed' | 'expired' | 'inactive' | 'issued';
	candidatePhase:
		| 'awaiting_ack'
		| 'committing'
		| 'draft'
		| 'failed'
		| 'none'
		| 'prepared'
		| 'probing';
	currentCandidateVersion: number;
	currentRevision: number | null;
	generationServicePaused: boolean;
	initializationEpoch: number;
	installationId: string;
	lifecycle: IntegrationLifecycle;
}

export interface CurrentIntegrationConfiguration {
	availability: IntegrationControlState['availability'];
	availabilityEpoch: number;
	generationServicePaused: boolean;
	publicUrl: string;
	revision: number;
	sveltePublicUrl: string;
	webUrl: string;
	workerUrl: string;
}

export interface RestrictedSession {
	csrfHash: Buffer;
	expiresAt: Date;
	id: string;
}

export interface RestrictedSessionTokens {
	csrfToken: string;
	expiresAt: Date;
	sessionToken: string;
}

export interface SetupState {
	addressDraft: IntegrationAddressDraft | null;
	candidatePhase: IntegrationControlState['candidatePhase'];
	currentRevision: number | null;
	lifecycle: IntegrationLifecycle;
	setupOpen: boolean;
}

export interface RecoveryState {
	addressDraft: IntegrationAddressDraft | null;
	availability: IntegrationControlState['availability'];
	breakGlassPhase: IntegrationControlState['breakGlassPhase'];
	currentRevision: number;
}
