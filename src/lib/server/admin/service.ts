import type { AppConfig } from '../config';
import { AppError } from '../errors';
import { validateInternalBaseUrl, validateNewApiPublicOrigin } from '../security/urls';
import { USER_ROLES } from '../auth/roles';
import { modelIdSchema } from '../token/model-capabilities';
import type { IntegrationPromotionCoordinator } from '../integration/coordinator';
import {
	AdminIntegrationConflictError,
	AdminModelAlreadyExistsError,
	AdminModelCatalogVersionConflictError,
	AdminRepository,
	AdminRepositoryError,
	AdminResourceNotFoundError
} from './repository';
import {
	integrationAddressesAdminSchema,
	modelCreateSchema,
	modelPatchSchema,
	quotaUpdateSchema,
	settingsPatchSchema,
	type QuotaUpdate,
	type SettingsPatch
} from './schemas';
import type {
	AdminSettings,
	AdminSettingsResponse,
	WorkbenchSettingsResponse
} from './types';

const SETTING_FIELDS = [
	'default_quota_bytes',
	'retention_days',
	'per_user_running_limit',
	'per_user_queued_limit',
	'worker_concurrency',
	'max_outputs_per_job',
	'generation_service_paused',
	'workbench_show_quality',
	'workbench_show_resolution',
	'workbench_show_custom_dimensions'
] as const;

function invalidRequest(): AppError {
	return new AppError('INVALID_REQUEST', '请求参数无效。', 400);
}

function repositoryError(error: unknown): never {
	if (error instanceof AdminResourceNotFoundError) {
		throw new AppError('RESOURCE_NOT_FOUND', '请求的资源不存在。', 404);
	}
	if (error instanceof AdminIntegrationConflictError) {
		throw new AppError('INTEGRATION_CONFLICT', '', 409);
	}
	if (error instanceof AdminModelCatalogVersionConflictError) {
		throw new AppError('MODEL_CATALOG_VERSION_CONFLICT', '', 409);
	}
	if (error instanceof AdminModelAlreadyExistsError) {
		throw new AppError('MODEL_ALREADY_EXISTS', '', 409);
	}
	throw new AppError('INTERNAL_ERROR', '服务器暂时无法处理请求。', 500, {}, { cause: error });
}

function requireModelAdministrator(role: number): void {
	if (role !== USER_ROLES.ADMIN && role !== USER_ROLES.SUPER_ADMIN) {
		throw new AppError('FORBIDDEN', '', 403);
	}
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

function settingsResponse(values: ReadonlyMap<string, unknown>, role: number, config: AppConfig): AdminSettingsResponse {
	const settings: AdminSettings = {
		default_quota_bytes: integerSetting(values, 'default_quota_bytes', 0, Number.MAX_SAFE_INTEGER),
		generation_service_paused: booleanSetting(values, 'generation_service_paused'),
		max_outputs_per_job: integerSetting(values, 'max_outputs_per_job', 1, 10),
		per_user_queued_limit: integerSetting(values, 'per_user_queued_limit', 0, Number.MAX_SAFE_INTEGER),
		per_user_running_limit: integerSetting(values, 'per_user_running_limit', 0, Number.MAX_SAFE_INTEGER),
		retention_days: integerSetting(values, 'retention_days', 0, 36500),
		workbench_show_custom_dimensions: booleanSetting(values, 'workbench_show_custom_dimensions'),
		workbench_show_quality: booleanSetting(values, 'workbench_show_quality'),
		workbench_show_resolution: booleanSetting(values, 'workbench_show_resolution'),
		worker_concurrency: integerSetting(values, 'worker_concurrency', 1, Number.MAX_SAFE_INTEGER)
	};
	if (role === USER_ROLES.SUPER_ADMIN) {
		return { settings, sso: { hmac_configured: Boolean(config.imageSsoHmacFile) } };
	}
	return { settings };
}

function normalizeSettingsPatch(patch: SettingsPatch): Readonly<Record<string, unknown>> {
	const normalized: Record<string, unknown> = {};
	for (const key of SETTING_FIELDS) {
		if (key in patch) normalized[key] = patch[key];
	}
	return normalized;
}

export class AdminService {
	constructor(
		private readonly repository: AdminRepository,
		private readonly config: AppConfig,
		private readonly integrationCoordinator?: Pick<
			IntegrationPromotionCoordinator,
			'reconcile' | 'start'
		>
	) {}

	async getSettings(role: number): Promise<AdminSettingsResponse> {
		try {
			return settingsResponse((await this.repository.readSettings()).values, role, this.config);
		} catch (error) {
			repositoryError(error);
		}
	}

	async getWorkbenchSettings(): Promise<WorkbenchSettingsResponse> {
		try {
			const settings = settingsResponse(
				(await this.repository.readSettings()).values,
				USER_ROLES.USER,
				this.config
			).settings;
			return {
				settings: {
					workbench_show_custom_dimensions: settings.workbench_show_custom_dimensions,
					workbench_show_quality: settings.workbench_show_quality,
					workbench_show_resolution: settings.workbench_show_resolution
				}
			};
		} catch (error) {
			repositoryError(error);
		}
	}

	async updateSettings(input: { actorId: string; patch: unknown; requestId: string; role: number }): Promise<AdminSettingsResponse> {
		const parsed = settingsPatchSchema.safeParse(input.patch);
		if (!parsed.success) throw invalidRequest();
		const patch = normalizeSettingsPatch(parsed.data);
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

	async getIntegrationAddresses(role: number) {
		if (role !== USER_ROLES.SUPER_ADMIN) {
			throw new AppError('FORBIDDEN', '', 403);
		}
		try {
			await this.integrationCoordinator?.reconcile().catch(() => undefined);
			return await this.repository.getIntegrationAddresses();
		} catch (error) {
			repositoryError(error);
		}
	}

	async updateIntegrationAddresses(input: {
		actorId: string;
		patch: unknown;
		requestId: string;
		role: number;
	}) {
		if (input.role !== USER_ROLES.SUPER_ADMIN) {
			throw new AppError('FORBIDDEN', '', 403);
		}
		const parsed = integrationAddressesAdminSchema.safeParse(input.patch);
		if (!parsed.success) throw invalidRequest();
		try {
			const updated = await this.repository.updateIntegrationAddresses({
				actorId: input.actorId,
				expectedCandidateVersion: parsed.data.expected_candidate_version,
				publicUrl: validateNewApiPublicOrigin(parsed.data.new_api_public_url),
				requestId: input.requestId,
				webUrl: validateInternalBaseUrl(parsed.data.new_api_web_url),
				workerUrl: validateInternalBaseUrl(parsed.data.new_api_worker_url)
			});
			await this.integrationCoordinator?.start(input.requestId).catch(() => undefined);
			return updated;
		} catch (error) {
			if (error instanceof AdminRepositoryError || error instanceof AdminIntegrationConflictError) {
				repositoryError(error);
			}
			throw invalidRequest();
		}
	}

	async listModels() {
		try {
			return await this.repository.listModels();
		} catch (error) {
			repositoryError(error);
		}
	}

	async createModel(input: {
		actorId: string;
		model: unknown;
		requestId: string;
		role: number;
	}) {
		requireModelAdministrator(input.role);
		const parsed = modelCreateSchema.safeParse(input.model);
		if (!parsed.success) throw invalidRequest();
		const { expected_catalog_version: expectedCatalogVersion, ...model } = parsed.data;
		try {
			return await this.repository.createModel({
				actorId: input.actorId,
				expectedCatalogVersion,
				model,
				requestId: input.requestId
			});
		} catch (error) {
			repositoryError(error);
		}
	}

	async updateModel(input: {
		actorId: string;
		modelId: string;
		patch: unknown;
		requestId: string;
		role: number;
	}) {
		requireModelAdministrator(input.role);
		if (!modelIdSchema.safeParse(input.modelId).success) throw invalidRequest();
		const parsed = modelPatchSchema.safeParse(input.patch);
		if (!parsed.success) throw invalidRequest();
		const { expected_catalog_version: expectedCatalogVersion, ...patch } = parsed.data;
		try {
			return await this.repository.updateModel({
				actorId: input.actorId,
				expectedCatalogVersion,
				modelId: input.modelId,
				patch,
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
