import type { ModelCapabilities } from '../token/model-capabilities';

export const ADMIN_SETTING_KEYS = [
	'default_quota_bytes',
	'retention_days',
	'per_user_running_limit',
	'per_user_queued_limit',
	'worker_concurrency',
	'max_outputs_per_job',
	'generation_service_paused',
	'new_api_public_url',
	'new_api_internal_url'
] as const;

export type AdminSettingKey = (typeof ADMIN_SETTING_KEYS)[number];
export type PublicAdminSettingKey = Exclude<
	AdminSettingKey,
	'new_api_public_url' | 'new_api_internal_url'
>;
export type NewApiSettingKey = 'new_api_public_url' | 'new_api_internal_url';

export interface AdminSettings {
	default_quota_bytes: number;
	generation_service_paused: boolean;
	max_outputs_per_job: number;
	new_api_internal_url?: string | null;
	new_api_public_url?: string | null;
	per_user_queued_limit: number;
	per_user_running_limit: number;
	retention_days: number;
	worker_concurrency: number;
}

export interface AdminSettingsResponse {
	settings: AdminSettings;
	sso?: { hmac_configured: boolean };
}

export interface AdminModel {
	capabilities: ModelCapabilities;
	display_name: string;
	enabled: boolean;
	model_id: string;
	reservation_bytes_per_output: number;
	updated_at: string;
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
