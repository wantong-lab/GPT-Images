import * as z from 'zod';

import { modelCapabilitiesSchema, modelIdSchema } from '../token/model-capabilities';
import { isSafeExternalText } from '../security/sensitive-text';

const safeBytes = z.number().int().nonnegative().safe();

export const settingsPatchSchema = z
	.strictObject({
		default_quota_bytes: safeBytes,
		generation_service_paused: z.boolean(),
		max_outputs_per_job: z.number().int().min(1).max(10),
		per_user_queued_limit: z.number().int().nonnegative().safe(),
		per_user_running_limit: z.number().int().nonnegative().safe(),
		retention_days: z.number().int().min(0).max(36500),
		worker_concurrency: z.number().int().min(1).safe()
	})
	.partial()
	.refine((value) => Object.keys(value).length > 0);

export const modelPatchSchema = z
	.strictObject({
		capabilities: modelCapabilitiesSchema,
		display_name: z.string().trim().min(1).max(255).refine(isSafeExternalText),
		enabled: z.boolean(),
		reservation_bytes_per_output: safeBytes
	})
	.partial()
	.refine((value) => Object.keys(value).length > 0);

export const modelIdParamSchema = modelIdSchema;

export const quotaUpdateSchema = z.strictObject({
	mode: z.enum(['fixed', 'inherit', 'unlimited']),
	quota_bytes: safeBytes.optional()
});

export const integrationAddressesAdminSchema = z.strictObject({
	expected_candidate_version: z.number().int().nonnegative().safe(),
	new_api_public_url: z.string().trim().min(1).max(2048),
	new_api_web_url: z.string().trim().min(1).max(2048),
	new_api_worker_url: z.string().trim().min(1).max(2048)
});

export type ModelPatch = z.infer<typeof modelPatchSchema>;
export type QuotaUpdate = z.infer<typeof quotaUpdateSchema>;
export type SettingsPatch = z.infer<typeof settingsPatchSchema>;
