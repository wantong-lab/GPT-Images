import type { AppConfig } from '../config';
import { AppError } from '../errors';
import { validateInternalBaseUrl, validatePublicOrigin } from '../security/urls';
import { USER_ROLES } from '../auth/roles';
import { modelIdSchema } from '../token/model-capabilities';
import { AdminRepository, AdminRepositoryError, AdminResourceNotFoundError } from './repository';
import {
	modelPatchSchema,
	quotaUpdateSchema,
	settingsPatchSchema,
	type ModelPatch,
	type QuotaUpdate,
	type SettingsPatch
} from './schemas';
import type { AdminSettings, AdminSettingsResponse } from './types';

const SETTING_FIELDS = [
	'default_quota_bytes',
	'retention_days',
	'per_user_running_limit',
	'per_user_queued_limit',
	'worker_concurrency',
	'max_outputs_per_job',
	'generation_service_paused'
] as const;

function invalidRequest(): AppError {
	return new AppError('INVALID_REQUEST', '请求参数无效。', 400);
}

function repositoryError(error: unknown): never {
	if (error instanceof AdminResourceNotFoundError) {
		throw new AppError('RESOURCE_NOT_FOUND', '请求的资源不存在。', 404);
	}
	throw new AppError('INTERNAL_ERROR', '服务器暂时无法处理请求。', 500, {}, { cause: error });
}

function settingValue(values: ReadonlyMap<string, unknown>, key: string): unknown {
	if (!values.has(key)) throw new AdminRepositoryError(`Missing setting ${key}`);
	return values.get(key);
}

function integerSetting(values: ReadonlyMap<string, unknown>, key: string, minimum: number, maximum?: number): number {
	const value = settingValue(values, key);
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || (maximum !== undefined && value > maximum)) {
		throw new AdminRepositoryError(`Invalid setting ${key}`);
	}
	return value;
}

function booleanSetting(values: ReadonlyMap<string, unknown>, key: string): boolean {
	const value = settingValue(values, key);
	if (typeof value !== 'boolean') throw new AdminRepositoryError(`Invalid setting ${key}`);
	return value;
}

function urlSetting(values: ReadonlyMap<string, unknown>, key: 'new_api_public_url' | 'new_api_internal_url', validate: (value: string) => string): string | null {
	const value = settingValue(values, key);
	if (value === null) return null;
	if (typeof value !== 'string') throw new AdminRepositoryError(`Invalid setting ${key}`);
	try {
		return validate(value);
	} catch {
		throw new AdminRepositoryError(`Invalid setting ${key}`);
	}
}

function settingsResponse(values: ReadonlyMap<string, unknown>, role: number, config: AppConfig): AdminSettingsResponse {
	const settings: AdminSettings = {
		default_quota_bytes: integerSetting(values, 'default_quota_bytes', 0, Number.MAX_SAFE_INTEGER),
		generation_service_paused: booleanSetting(values, 'generation_service_paused'),
		max_outputs_per_job: integerSetting(values, 'max_outputs_per_job', 1, 10),
		per_user_queued_limit: integerSetting(values, 'per_user_queued_limit', 0, Number.MAX_SAFE_INTEGER),
		per_user_running_limit: integerSetting(values, 'per_user_running_limit', 0, Number.MAX_SAFE_INTEGER),
		retention_days: integerSetting(values, 'retention_days', 0, 36500),
		worker_concurrency: integerSetting(values, 'worker_concurrency', 1, Number.MAX_SAFE_INTEGER)
	};
	if (role === USER_ROLES.SUPER_ADMIN) {
		settings.new_api_public_url = urlSetting(values, 'new_api_public_url', validatePublicOrigin);
		settings.new_api_internal_url = urlSetting(values, 'new_api_internal_url', validateInternalBaseUrl);
		return { settings, sso: { hmac_configured: Boolean(config.imageSsoHmacFile) } };
	}
	return { settings };
}

function checkDistinctUrls(publicUrl: string | null, internalUrl: string | null): void {
	if (publicUrl !== null && internalUrl !== null && publicUrl === internalUrl) throw invalidRequest();
}

function normalizeSettingsPatch(patch: SettingsPatch, role: number, current: ReadonlyMap<string, unknown>): Readonly<Record<string, unknown>> {
	const normalized: Record<string, unknown> = {};
	for (const key of SETTING_FIELDS) {
		if (key in patch) normalized[key] = patch[key];
	}
	const hasPublic = 'new_api_public_url' in patch;
	const hasInternal = 'new_api_internal_url' in patch;
	if ((hasPublic || hasInternal) && role !== USER_ROLES.SUPER_ADMIN) throw new AppError('FORBIDDEN', '当前账户无权执行此操作。', 403);
	let nextPublic = hasPublic ? null : current.has('new_api_public_url') ? urlSetting(current, 'new_api_public_url', validatePublicOrigin) : null;
	let nextInternal = hasInternal ? null : current.has('new_api_internal_url') ? urlSetting(current, 'new_api_internal_url', validateInternalBaseUrl) : null;
	if (hasPublic) {
		if (patch.new_api_public_url === null) normalized.new_api_public_url = null;
		else {
			try {
				nextPublic = validatePublicOrigin(patch.new_api_public_url!);
				normalized.new_api_public_url = nextPublic;
			} catch {
				throw invalidRequest();
			}
		}
	}
	if (hasInternal) {
		if (patch.new_api_internal_url === null) normalized.new_api_internal_url = null;
		else {
			try {
				nextInternal = validateInternalBaseUrl(patch.new_api_internal_url!);
				normalized.new_api_internal_url = nextInternal;
			} catch {
				throw invalidRequest();
			}
		}
	}
	checkDistinctUrls(nextPublic, nextInternal);
	return normalized;
}

export class AdminService {
	constructor(private readonly repository: AdminRepository, private readonly config: AppConfig) {}

	async getSettings(role: number): Promise<AdminSettingsResponse> {
		try {
			return settingsResponse((await this.repository.readSettings()).values, role, this.config);
		} catch (error) {
			repositoryError(error);
		}
	}

	async updateSettings(input: { actorId: string; patch: unknown; requestId: string; role: number }): Promise<AdminSettingsResponse> {
		const parsed = settingsPatchSchema.safeParse(input.patch);
		if (!parsed.success) throw invalidRequest();
		let current: ReadonlyMap<string, unknown>;
		try {
			current = (await this.repository.readSettings()).values;
		} catch (error) {
			repositoryError(error);
		}
		const patch = normalizeSettingsPatch(parsed.data, input.role, current!);
		try {
			const result = await this.repository.updateSettings({
				actorId: input.actorId,
				patch,
				requestId: input.requestId
			});
			return settingsResponse(result.values, input.role, this.config);
		} catch (error) {
			repositoryError(error);
		}
	}

	async listModels() {
		try {
			return await this.repository.listModels();
		} catch (error) {
			repositoryError(error);
		}
	}

	async updateModel(input: { actorId: string; modelId: string; patch: unknown; requestId: string }) {
		if (!modelIdSchema.safeParse(input.modelId).success) throw invalidRequest();
		const parsed = modelPatchSchema.safeParse(input.patch);
		if (!parsed.success) throw invalidRequest();
		try {
			return await this.repository.updateModel({
				actorId: input.actorId,
				modelId: input.modelId,
				patch: parsed.data as ModelPatch,
				requestId: input.requestId
			});
		} catch (error) {
			repositoryError(error);
		}
	}

	async getUserQuota(userId: string) {
		try {
			return await this.repository.getUserQuota(userId);
		} catch (error) {
			repositoryError(error);
		}
	}

	async updateUserQuota(input: { actorId: string; patch: unknown; requestId: string; userId: string }) {
		const parsed = quotaUpdateSchema.safeParse(input.patch);
		if (!parsed.success) throw invalidRequest();
		const quota: QuotaUpdate = parsed.data;
		if (quota.mode === 'fixed' && quota.quota_bytes === undefined) throw invalidRequest();
		if (quota.mode !== 'fixed' && quota.quota_bytes !== undefined) throw invalidRequest();
		try {
			return await this.repository.updateUserQuota({
				actorId: input.actorId,
				mode: quota.mode,
				quotaBytes: quota.mode === 'fixed' ? quota.quota_bytes! : null,
				requestId: input.requestId,
				userId: input.userId
			});
		} catch (error) {
			repositoryError(error);
		}
	}
}
