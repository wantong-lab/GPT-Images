import type { Pool, PoolClient } from 'pg';

import { withTransaction } from '../db/transaction';
import { modelCapabilitiesSchema, modelIdSchema } from '../token/model-capabilities';
import type {
	AdminIntegrationAddressesResponse,
	AdminModel,
	AdminModelCatalog,
	AdminModelMutationResult,
	AdminSettingKey,
	AdminUserQuotaResponse
} from './types';
import { ADMIN_SETTING_KEYS } from './types';

const MAX_SAFE_BYTES = 9_007_199_254_740_991n;
const USER_JOB_LOCK_NAMESPACE = 'image-job-user:';

export class AdminRepositoryError extends Error {
	constructor(message = 'Admin repository is unavailable') {
		super(message);
		this.name = 'AdminRepositoryError';
	}
}

export class AdminResourceNotFoundError extends Error {
	constructor() {
		super('Admin resource was not found');
		this.name = 'AdminResourceNotFoundError';
	}
}

export class AdminModelAlreadyExistsError extends Error {
	constructor() {
		super('Model capability already exists');
		this.name = 'AdminModelAlreadyExistsError';
	}
}

export class AdminModelCatalogVersionConflictError extends Error {
	constructor() {
		super('Model catalog version changed');
		this.name = 'AdminModelCatalogVersionConflictError';
	}
}

export class AdminIntegrationConflictError extends Error {
	constructor() {
		super('Integration address candidate changed or is frozen');
		this.name = 'AdminIntegrationConflictError';
	}
}

export interface StoredSettings {
	values: ReadonlyMap<AdminSettingKey, unknown>;
}

export interface SettingsUpdateInput {
	actorId: string;
	patch: Readonly<Partial<Record<AdminSettingKey, unknown>>>;
	requestId: string;
}

export interface ModelCreateInput {
	actorId: string;
	expectedCatalogVersion: number;
	model: Readonly<Pick<AdminModel, 'capabilities' | 'display_name' | 'enabled' | 'model_id' | 'reservation_bytes_per_output'>>;
	requestId: string;
}

export interface ModelUpdateInput {
	actorId: string;
	expectedCatalogVersion: number;
	modelId: string;
	patch: Readonly<Partial<Pick<AdminModel, 'capabilities' | 'display_name' | 'enabled' | 'reservation_bytes_per_output'>>>;
	requestId: string;
}

interface SettingRow {
	key: AdminSettingKey;
	value: unknown;
}

interface ModelRow {
	capabilities: unknown;
	display_name: string;
	enabled: boolean;
	model_id: string;
	reservation_bytes_per_output: string;
	updated_at: Date;
}

interface ModelCatalogRow {
	capabilities: unknown | null;
	catalog_version: string;
	display_name: string | null;
	enabled: boolean | null;
	model_id: string | null;
	reservation_bytes_per_output: string | null;
	updated_at: Date | null;
}

interface ModelCatalogStateRow {
	catalog_version: string;
}

interface QuotaRow {
	default_quota_bytes: string | null;
	over_quota: boolean;
	quota_bytes: string | null;
	quota_mode: 'fixed' | 'inherit' | 'unlimited' | null;
	reserved_bytes: string;
	result_bytes: string;
	temporary_bytes: string;
	new_api_user_id: string;
	status: number;
	user_id: string;
	username: string;
}

interface IntegrationAddressesRow {
	availability: AdminIntegrationAddressesResponse['availability'];
	candidate_phase: AdminIntegrationAddressesResponse['candidate_phase'];
	current_candidate_version: string;
	current_revision: string | null;
	public_url: string | null;
	web_url: string | null;
	worker_url: string | null;
}

function safeBigInt(value: string | number | bigint, field: string): bigint {
	try {
		const parsed = BigInt(value);
		if (parsed < 0n) throw new Error();
		return parsed;
	} catch {
		throw new AdminRepositoryError(`Invalid ${field}`);
	}
}

function safeNumber(value: string | number | bigint, field: string): number {
	const parsed = safeBigInt(value, field);
	if (parsed > MAX_SAFE_BYTES) throw new AdminRepositoryError(`Invalid ${field}`);
	return Number(parsed);
}

function jsonValue(value: unknown): string {
	try {
		const encoded = JSON.stringify(value);
		if (encoded === undefined) throw new Error();
		return encoded;
	} catch {
		throw new AdminRepositoryError('Invalid JSON value');
	}
}

function modelFromRow(row: ModelRow): AdminModel {
	const parsedCapabilities = modelCapabilitiesSchema.safeParse(row.capabilities);
	if (!parsedCapabilities.success || !modelIdSchema.safeParse(row.model_id).success) {
		throw new AdminRepositoryError('Invalid model capability row');
	}
	return {
		capabilities: parsedCapabilities.data,
		display_name: row.display_name,
		enabled: row.enabled,
		model_id: row.model_id,
		reservation_bytes_per_output: safeNumber(row.reservation_bytes_per_output, 'model reservation'),
		updated_at: row.updated_at.toISOString()
	};
}

function modelFromCatalogRow(row: ModelCatalogRow): AdminModel | undefined {
	if (row.model_id === null) return undefined;
	if (
		row.display_name === null ||
		row.enabled === null ||
		row.reservation_bytes_per_output === null ||
		row.updated_at === null
	) {
		throw new AdminRepositoryError('Invalid model catalog row');
	}
	return modelFromRow({
		capabilities: row.capabilities,
		display_name: row.display_name,
		enabled: row.enabled,
		model_id: row.model_id,
		reservation_bytes_per_output: row.reservation_bytes_per_output,
		updated_at: row.updated_at
	});
}

function isUniqueViolation(error: unknown): boolean {
	return (
		typeof error === 'object' &&
		error !== null &&
		'code' in error &&
		(error as { code?: unknown }).code === '23505' &&
		'constraint' in error &&
		(error as { constraint?: unknown }).constraint === 'model_capabilities_pkey'
	);
}

async function lockModelCatalogVersion(client: PoolClient): Promise<number> {
	const result = await client.query<ModelCatalogStateRow>(
		`SELECT catalog_version::text AS catalog_version
		 FROM model_catalog_state
		 WHERE singleton = true
		 FOR UPDATE`
	);
	const row = result.rows[0];
	if (!row) throw new AdminRepositoryError('Model catalog state is unavailable');
	return safeNumber(row.catalog_version, 'model catalog version');
}

async function readModelCatalogVersion(client: PoolClient): Promise<number> {
	const result = await client.query<ModelCatalogStateRow>(
		`SELECT catalog_version::text AS catalog_version
		 FROM model_catalog_state
		 WHERE singleton = true`
	);
	const row = result.rows[0];
	if (!row) throw new AdminRepositoryError('Model catalog state is unavailable');
	return safeNumber(row.catalog_version, 'model catalog version');
}

function requireCatalogVersion(current: number, expected: number): void {
	if (current !== expected) throw new AdminModelCatalogVersionConflictError();
}

async function requireAdvancedCatalogVersion(
	client: PoolClient,
	expectedCatalogVersion: number
): Promise<number> {
	const actual = await readModelCatalogVersion(client);
	if (actual !== expectedCatalogVersion + 1) {
		throw new AdminRepositoryError('Model catalog version did not advance exactly once');
	}
	return actual;
}

function quotaFromRow(row: QuotaRow): AdminUserQuotaResponse {
	const mode = row.quota_mode ?? 'inherit';
	if (mode === 'fixed' && row.quota_bytes === null) throw new AdminRepositoryError('Fixed quota is missing');
	if (mode !== 'fixed' && row.quota_bytes !== null) throw new AdminRepositoryError('Unexpected quota value');
	const quotaBytes = mode === 'fixed' ? safeNumber(row.quota_bytes!, 'quota bytes') : null;
	const effectiveQuota =
		mode === 'unlimited'
			? null
			: mode === 'fixed'
				? quotaBytes
				: row.default_quota_bytes === null
					? (() => {
							throw new AdminRepositoryError('Default quota is missing');
						})()
					: safeNumber(row.default_quota_bytes, 'default quota');
	return {
		quota: {
			effective_quota_bytes: effectiveQuota,
			mode,
			over_quota: row.over_quota,
			quota_bytes: quotaBytes,
			reserved_bytes: safeNumber(row.reserved_bytes, 'reserved bytes'),
			result_bytes: safeNumber(row.result_bytes, 'result bytes'),
			temporary_bytes: safeNumber(row.temporary_bytes, 'temporary bytes')
		},
		user: {
			id: row.user_id,
			new_api_user_id: safeNumber(row.new_api_user_id, 'New API user ID'),
			status: row.status,
			username: row.username
		}
	};
}

function integrationAddressesFromRow(row: IntegrationAddressesRow): AdminIntegrationAddressesResponse {
	return {
		availability: row.availability,
		candidate_phase: row.candidate_phase,
		candidate_version: safeNumber(row.current_candidate_version, 'integration candidate version'),
		current_revision:
			row.current_revision === null ? null : safeNumber(row.current_revision, 'integration revision'),
		new_api_public_url: row.public_url,
		new_api_web_url: row.web_url,
		new_api_worker_url: row.worker_url
	};
}

async function lockUser(client: PoolClient, userId: string): Promise<void> {
	await client.query(
		`SELECT pg_advisory_xact_lock(
		   hashtextextended($2 || $1::uuid::text, 0)
		 )`,
		[userId, USER_JOB_LOCK_NAMESPACE]
	);
}

async function insertAudit(
	client: PoolClient,
	input: {
		action: string;
		after: Record<string, unknown>;
		actorId: string;
		before: Record<string, unknown>;
		requestId: string;
		targetId: string;
		targetType: 'integration' | 'setting' | 'user';
	}
): Promise<void> {
	await client.query(
		`INSERT INTO audit_logs
		 (actor_user_id, action, target_type, target_id, before, after, request_id)
		 VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7)`,
		[
			input.actorId,
			input.action,
			input.targetType,
			input.targetId,
			jsonValue(input.before),
			jsonValue(input.after),
			input.requestId
		]
	);
}

export class AdminRepository {
	constructor(private readonly pool: Pool) {}

	async readSettings(): Promise<StoredSettings> {
		try {
			const result = await this.pool.query<SettingRow>(
				`SELECT key, value
				 FROM app_settings
				 WHERE key = ANY($1::text[])
				 ORDER BY key`,
				[ADMIN_SETTING_KEYS]
			);
			const values = new Map<AdminSettingKey, unknown>();
			for (const row of result.rows) values.set(row.key, row.value);
			return { values };
		} catch (error) {
			if (error instanceof AdminRepositoryError) throw error;
			throw new AdminRepositoryError();
		}
	}

	async updateSettings(input: SettingsUpdateInput): Promise<StoredSettings> {
		try {
			return await withTransaction(this.pool, async (client) => {
				const currentResult = await client.query<SettingRow>(
					`SELECT key, value
					 FROM app_settings
					 WHERE key = ANY($1::text[])
					 ORDER BY key
					 FOR UPDATE`,
					[ADMIN_SETTING_KEYS]
				);
				const current = new Map<AdminSettingKey, unknown>();
				for (const row of currentResult.rows) current.set(row.key, row.value);

				for (const key of ADMIN_SETTING_KEYS) {
					if (!(key in input.patch)) continue;
					const next = input.patch[key];
					const previous = current.get(key);
					if (JSON.stringify(previous) === JSON.stringify(next)) continue;
					await client.query(
						`INSERT INTO app_settings (key, value, updated_by)
						 VALUES ($1, $2::jsonb, $3)
						 ON CONFLICT (key) DO UPDATE
						 SET value = EXCLUDED.value,
						     updated_by = EXCLUDED.updated_by,
						     version = app_settings.version + 1`,
						[key, jsonValue(next), input.actorId]
					);
					await insertAudit(client, {
						action: 'settings.update',
						after: { value: next ?? null },
						actorId: input.actorId,
						before: { value: previous ?? null },
						requestId: input.requestId,
						targetId: key,
						targetType: 'setting'
					});
					current.set(key, next);
				}
				return { values: current };
			});
		} catch (error) {
			if (error instanceof AdminRepositoryError) throw error;
			throw new AdminRepositoryError();
		}
	}

	async getIntegrationAddresses(): Promise<AdminIntegrationAddressesResponse> {
		try {
			const result = await this.pool.query<IntegrationAddressesRow>(
				`SELECT control.current_candidate_version::text, control.current_revision::text,
				        control.candidate_phase, control.availability,
				        candidate.public_url, candidate.web_url, candidate.worker_url
				 FROM integration_control AS control
				 LEFT JOIN integration_address_candidates AS candidate
				   ON candidate.version = control.current_candidate_version
				 WHERE control.singleton = true`
			);
			const row = result.rows[0];
			if (!row) throw new AdminRepositoryError('Integration control row is unavailable');
			return integrationAddressesFromRow(row);
		} catch (error) {
			if (error instanceof AdminRepositoryError) throw error;
			throw new AdminRepositoryError();
		}
	}

	async updateIntegrationAddresses(input: {
		actorId: string;
		expectedCandidateVersion: number;
		publicUrl: string;
		requestId: string;
		webUrl: string;
		workerUrl: string;
	}): Promise<AdminIntegrationAddressesResponse> {
		try {
			return await withTransaction(this.pool, async (client) => {
				const currentResult = await client.query<IntegrationAddressesRow>(
					`SELECT control.current_candidate_version::text, control.current_revision::text,
					        control.candidate_phase, control.availability,
					        candidate.public_url, candidate.web_url, candidate.worker_url
					 FROM integration_control AS control
					 LEFT JOIN integration_address_candidates AS candidate
					   ON candidate.version = control.current_candidate_version
					 WHERE control.singleton = true
					 FOR UPDATE OF control`
				);
				const currentRow = currentResult.rows[0];
				if (!currentRow) throw new AdminRepositoryError('Integration control row is unavailable');
				const current = integrationAddressesFromRow(currentRow);
				if (current.candidate_version !== input.expectedCandidateVersion) {
					throw new AdminIntegrationConflictError();
				}
				if (
					current.candidate_phase === 'probing' ||
					current.candidate_phase === 'prepared' ||
					current.candidate_phase === 'committing' ||
					current.candidate_phase === 'awaiting_ack'
				) {
					throw new AdminIntegrationConflictError();
				}
				const nextVersion = current.candidate_version + 1;
				if (!Number.isSafeInteger(nextVersion)) throw new AdminRepositoryError('Candidate version exhausted');
				await client.query(
					`INSERT INTO integration_address_candidates
					 (version, public_url, web_url, worker_url)
					 VALUES ($1, $2, $3, $4)`,
					[nextVersion, input.publicUrl, input.webUrl, input.workerUrl]
				);
				await client.query(
					`UPDATE integration_control
					 SET current_candidate_version = $1, candidate_phase = 'draft'
					 WHERE singleton = true`,
					[nextVersion]
				);
				await insertAudit(client, {
					action: 'integration.addresses.update',
					after: {
						candidate_version: nextVersion,
						public_url: input.publicUrl,
						web_url: input.webUrl,
						worker_url: input.workerUrl
					},
					actorId: input.actorId,
					before: {
						candidate_version: current.candidate_version,
						public_url: current.new_api_public_url,
						web_url: current.new_api_web_url,
						worker_url: current.new_api_worker_url
					},
					requestId: input.requestId,
					targetId: 'new-api-addresses',
					targetType: 'integration'
				});
				return {
					...current,
					candidate_phase: 'draft',
					candidate_version: nextVersion,
					new_api_public_url: input.publicUrl,
					new_api_web_url: input.webUrl,
					new_api_worker_url: input.workerUrl
				};
			});
		} catch (error) {
			if (error instanceof AdminIntegrationConflictError || error instanceof AdminRepositoryError) throw error;
			throw new AdminRepositoryError();
		}
	}

	async listModels(): Promise<AdminModelCatalog> {
		try {
			const result = await this.pool.query<ModelCatalogRow>(
				`SELECT state.catalog_version::text AS catalog_version,
				        model.model_id, model.enabled, model.display_name, model.capabilities,
				        model.reservation_bytes_per_output::text AS reservation_bytes_per_output,
				        model.updated_at
				 FROM model_catalog_state AS state
				 LEFT JOIN model_capabilities AS model ON true
				 WHERE state.singleton = true
				 ORDER BY model.model_id`
			);
			const first = result.rows[0];
			if (!first) throw new AdminRepositoryError('Model catalog state is unavailable');
			const catalogVersion = safeNumber(first.catalog_version, 'model catalog version');
			const models: AdminModel[] = [];
			for (const row of result.rows) {
				if (safeNumber(row.catalog_version, 'model catalog version') !== catalogVersion) {
					throw new AdminRepositoryError('Inconsistent model catalog snapshot');
				}
				const model = modelFromCatalogRow(row);
				if (model) models.push(model);
			}
			return { catalog_version: catalogVersion, models };
		} catch (error) {
			if (error instanceof AdminRepositoryError) throw error;
			throw new AdminRepositoryError();
		}
	}

	async createModel(input: ModelCreateInput): Promise<AdminModelMutationResult> {
		try {
			return await withTransaction(this.pool, async (client) => {
				const catalogVersion = await lockModelCatalogVersion(client);
				requireCatalogVersion(catalogVersion, input.expectedCatalogVersion);
				const existing = await client.query('SELECT 1 FROM model_capabilities WHERE model_id = $1', [
					input.model.model_id
				]);
				if (existing.rowCount !== 0) throw new AdminModelAlreadyExistsError();
				const created = await client.query<ModelRow>(
					`INSERT INTO model_capabilities
					 (model_id, enabled, display_name, capabilities,
					  reservation_bytes_per_output, updated_by)
					 VALUES ($1, $2, $3, $4::jsonb, $5, $6)
					 RETURNING model_id, enabled, display_name, capabilities,
					           reservation_bytes_per_output::text AS reservation_bytes_per_output,
					           updated_at`,
					[
						input.model.model_id,
						input.model.enabled,
						input.model.display_name,
						jsonValue(input.model.capabilities),
						input.model.reservation_bytes_per_output,
						input.actorId
					]
				);
				const createdRow = created.rows[0];
				if (!createdRow) throw new AdminRepositoryError('Unable to create model capability');
				const model = modelFromRow(createdRow);
				const nextCatalogVersion = await requireAdvancedCatalogVersion(
					client,
					input.expectedCatalogVersion
				);
				await insertAudit(client, {
					action: 'model_capability.create',
					after: { ...model, catalog_version: nextCatalogVersion },
					actorId: input.actorId,
					before: {},
					requestId: input.requestId,
					targetId: input.model.model_id,
					targetType: 'setting'
				});
				return { catalog_version: nextCatalogVersion, model };
			});
		} catch (error) {
			if (isUniqueViolation(error)) throw new AdminModelAlreadyExistsError();
			if (
				error instanceof AdminModelAlreadyExistsError ||
				error instanceof AdminModelCatalogVersionConflictError ||
				error instanceof AdminRepositoryError
			) {
				throw error;
			}
			throw new AdminRepositoryError();
		}
	}

	async updateModel(input: ModelUpdateInput): Promise<AdminModelMutationResult> {
		try {
			return await withTransaction(this.pool, async (client) => {
				const catalogVersion = await lockModelCatalogVersion(client);
				requireCatalogVersion(catalogVersion, input.expectedCatalogVersion);
				const currentResult = await client.query<ModelRow>(
					`SELECT model_id, enabled, display_name, capabilities,
					        reservation_bytes_per_output::text AS reservation_bytes_per_output,
					        updated_at
					 FROM model_capabilities
					 WHERE model_id = $1
					 FOR UPDATE`,
					[input.modelId]
				);
				const currentRow = currentResult.rows[0];
				if (!currentRow) throw new AdminResourceNotFoundError();
				const before = modelFromRow(currentRow);
				const assignments: string[] = [];
				const values: unknown[] = [input.modelId];
				const add = (column: string, value: unknown): void => {
					assignments.push(`${column} = $${values.length + 1}`);
					values.push(value);
				};
				if ('enabled' in input.patch) add('enabled', input.patch.enabled);
				if ('display_name' in input.patch) add('display_name', input.patch.display_name);
				if ('capabilities' in input.patch) {
					assignments.push(`capabilities = $${values.length + 1}::jsonb`);
					values.push(jsonValue(input.patch.capabilities));
				}
				if ('reservation_bytes_per_output' in input.patch) {
					add('reservation_bytes_per_output', input.patch.reservation_bytes_per_output);
				}
				assignments.push(`updated_by = $${values.length + 1}`);
				values.push(input.actorId);
				assignments.push('updated_at = now()');
				const updated = await client.query<ModelRow>(
					`UPDATE model_capabilities
					 SET ${assignments.join(', ')}
					 WHERE model_id = $1
					 RETURNING model_id, enabled, display_name, capabilities,
					           reservation_bytes_per_output::text AS reservation_bytes_per_output,
					           updated_at`,
					values
				);
				const afterRow = updated.rows[0];
				if (!afterRow) throw new AdminRepositoryError('Unable to update model capability');
				const after = modelFromRow(afterRow);
				const nextCatalogVersion = await requireAdvancedCatalogVersion(
					client,
					input.expectedCatalogVersion
				);
				await insertAudit(client, {
					action: 'model_capability.update',
					after: { ...after, catalog_version: nextCatalogVersion },
					actorId: input.actorId,
					before: { ...before, catalog_version: catalogVersion },
					requestId: input.requestId,
					targetId: input.modelId,
					targetType: 'setting'
				});
				return { catalog_version: nextCatalogVersion, model: after };
			});
		} catch (error) {
			if (
				error instanceof AdminModelCatalogVersionConflictError ||
				error instanceof AdminRepositoryError ||
				error instanceof AdminResourceNotFoundError
			) {
				throw error;
			}
			throw new AdminRepositoryError();
		}
	}

	async getUserQuota(userId: string): Promise<AdminUserQuotaResponse> {
		try {
			const result = await this.pool.query<QuotaRow>(
				`SELECT p.id AS user_id, p.new_api_user_id::text, p.username, p.status,
				        q.mode AS quota_mode, q.quota_bytes::text,
				        settings.value #>> '{}' AS default_quota_bytes,
				        COALESCE(a.result_bytes, 0)::text AS result_bytes,
				        COALESCE(a.temporary_bytes, 0)::text AS temporary_bytes,
				        COALESCE(a.reserved_bytes, 0)::text AS reserved_bytes,
				        COALESCE(a.over_quota, false) AS over_quota
				 FROM user_profiles p
				 LEFT JOIN user_storage_quotas q ON q.user_id = p.id
				 LEFT JOIN storage_accounts a ON a.user_id = p.id
				 LEFT JOIN app_settings settings ON settings.key = 'default_quota_bytes'
				 WHERE p.id = $1`,
				[userId]
			);
			const row = result.rows[0];
			if (!row) throw new AdminResourceNotFoundError();
			return quotaFromRow(row);
		} catch (error) {
			if (error instanceof AdminRepositoryError || error instanceof AdminResourceNotFoundError) throw error;
			throw new AdminRepositoryError();
		}
	}

	async updateUserQuota(input: {
		actorId: string;
		mode: 'fixed' | 'inherit' | 'unlimited';
		quotaBytes: number | null;
		requestId: string;
		userId: string;
	}): Promise<AdminUserQuotaResponse> {
		try {
			return await withTransaction(this.pool, async (client) => {
				await lockUser(client, input.userId);
				const profile = await client.query(
					`SELECT id
					 FROM user_profiles
					 WHERE id = $1
					 FOR UPDATE`,
					[input.userId]
				);
				if (profile.rowCount !== 1) throw new AdminResourceNotFoundError();
				await client.query(
					`INSERT INTO storage_accounts (user_id)
					 VALUES ($1)
					 ON CONFLICT (user_id) DO NOTHING`,
					[input.userId]
				);
				await client.query(
					`SELECT user_id
					 FROM storage_accounts
					 WHERE user_id = $1
					 FOR UPDATE`,
					[input.userId]
				);
				const currentResult = await client.query<QuotaRow>(
					`SELECT p.id AS user_id, p.new_api_user_id::text, p.username, p.status,
					        q.mode AS quota_mode, q.quota_bytes::text,
					        settings.value #>> '{}' AS default_quota_bytes,
					        COALESCE(a.result_bytes, 0)::text AS result_bytes,
					        COALESCE(a.temporary_bytes, 0)::text AS temporary_bytes,
					        COALESCE(a.reserved_bytes, 0)::text AS reserved_bytes,
					        COALESCE(a.over_quota, false) AS over_quota
					 FROM user_profiles p
					 LEFT JOIN user_storage_quotas q ON q.user_id = p.id
					 LEFT JOIN storage_accounts a ON a.user_id = p.id
					 LEFT JOIN app_settings settings ON settings.key = 'default_quota_bytes'
					 WHERE p.id = $1`,
					[input.userId]
				);
				const currentRow = currentResult.rows[0];
				if (!currentRow) throw new AdminResourceNotFoundError();
				const before = quotaFromRow(currentRow);
				await client.query(
					`INSERT INTO user_storage_quotas (user_id, mode, quota_bytes, updated_by)
					 VALUES ($1, $2, $3, $4)
					 ON CONFLICT (user_id) DO UPDATE
					 SET mode = EXCLUDED.mode,
					     quota_bytes = EXCLUDED.quota_bytes,
					     updated_by = EXCLUDED.updated_by`,
					[input.userId, input.mode, input.quotaBytes, input.actorId]
				);
				const effectiveQuota =
					input.mode === 'unlimited'
						? null
						: input.mode === 'fixed'
							? BigInt(input.quotaBytes ?? 0)
							: currentRow.default_quota_bytes === null
								? (() => {
										throw new AdminRepositoryError('Default quota is missing');
									})()
									: safeBigInt(currentRow.default_quota_bytes, 'default quota');
				const used =
					safeBigInt(currentRow.result_bytes, 'result bytes') +
					safeBigInt(currentRow.temporary_bytes, 'temporary bytes') +
					safeBigInt(currentRow.reserved_bytes, 'reserved bytes');
				const overQuota = effectiveQuota !== null && used > effectiveQuota;
				await client.query('UPDATE storage_accounts SET over_quota = $2 WHERE user_id = $1', [
					input.userId,
					overQuota
				]);
				const finalResult = await client.query<QuotaRow>(
					`SELECT p.id AS user_id, p.new_api_user_id::text, p.username, p.status,
					        q.mode AS quota_mode, q.quota_bytes::text,
					        settings.value #>> '{}' AS default_quota_bytes,
					        COALESCE(a.result_bytes, 0)::text AS result_bytes,
					        COALESCE(a.temporary_bytes, 0)::text AS temporary_bytes,
					        COALESCE(a.reserved_bytes, 0)::text AS reserved_bytes,
					        COALESCE(a.over_quota, false) AS over_quota
					 FROM user_profiles p
					 LEFT JOIN user_storage_quotas q ON q.user_id = p.id
					 LEFT JOIN storage_accounts a ON a.user_id = p.id
					 LEFT JOIN app_settings settings ON settings.key = 'default_quota_bytes'
					 WHERE p.id = $1`,
					[input.userId]
				);
				const finalRow = finalResult.rows[0];
				if (!finalRow) throw new AdminRepositoryError('Unable to load updated quota');
				const after = quotaFromRow(finalRow);
				await insertAudit(client, {
					action: 'quota.update',
					after: { ...after.quota },
					actorId: input.actorId,
					before: { ...before.quota },
					requestId: input.requestId,
					targetId: input.userId,
					targetType: 'user'
				});
				return after;
			});
		} catch (error) {
			if (error instanceof AdminRepositoryError || error instanceof AdminResourceNotFoundError) throw error;
			throw new AdminRepositoryError();
		}
	}
}
