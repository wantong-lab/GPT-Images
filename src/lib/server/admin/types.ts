import type { ModelCapabilities } from '../token/model-capabilities';

export const ADMIN_SETTING_KEYS = [
	'default_quota_bytes',
	'retention_days',
	'per_user_running_limit',
	'per_user_queued_limit',
	'worker_concurrency',
	'max_outputs_per_job',
	'generation_service_paused'
] as const;

export type AdminSettingKey = (typeof ADMIN_SETTING_KEYS)[number];
export type PublicAdminSettingKey = AdminSettingKey;

export interface AdminSettings {
	default_quota_bytes: number;
	generation_service_paused: boolean;
	max_outputs_per_job: number;
	per_user_queued_limit: number;
	per_user_running_limit: number;
	retention_days: number;
	worker_concurrency: number;
}

export interface AdminSettingsResponse {
	settings: AdminSettings;
	sso?: { hmac_configured: boolean };
}

export interface AdminIntegrationAddressesResponse {
	availability: 'available' | 'unavailable' | 'unknown';
	candidate_phase: 'awaiting_ack' | 'committing' | 'draft' | 'failed' | 'none' | 'prepared' | 'probing';
	candidate_version: number;
	current_revision: number | null;
	new_api_public_url: string | null;
	new_api_web_url: string | null;
	new_api_worker_url: string | null;
}

export interface AdminModel {
	capabilities: ModelCapabilities;
	display_name: string;
	enabled: boolean;
	model_id: string;
	reservation_bytes_per_output: number;
	updated_at: string;
}

export interface AdminModelCatalog {
	catalog_version: number;
	models: AdminModel[];
}

export interface AdminModelMutationResult {
	catalog_version: number;
	model: AdminModel;
}

export interface AdminUserQuota {
	effective_quota_bytes: number | null;
	over_quota: boolean;
	quota_bytes: number | null;
	reserved_bytes: number;
	result_bytes: number;
	temporary_bytes: number;
	mode: 'fixed' | 'inherit' | 'unlimited';
}

export interface AdminUserQuotaResponse {
	quota: AdminUserQuota;
	user: {
		id: string;
		new_api_user_id: number;
		status: number;
		username: string;
	};
}
