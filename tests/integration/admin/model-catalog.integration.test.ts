import { randomUUID } from 'node:crypto';

import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
	AdminModelAlreadyExistsError,
	AdminModelCatalogVersionConflictError,
	AdminRepository
} from '$lib/server/admin/repository';
import { closeDbPool, createDbPool, runMigrations } from '$lib/server/db';
import type { ModelCapabilities } from '$lib/server/token/model-capabilities';

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const suffix = randomUUID();
const modelPrefix = `admin-catalog-${suffix}`;
const integrationRevision = 7_000_000_000 + Math.floor(Math.random() * 1_000_000);
const capabilities: ModelCapabilities = {
	max_reference_images: 0,
	modes: ['generation'],
	n: { default: 1, max: 4, min: 1 },
	output_format: ['png'],
	schema_version: 1,
	supports_mask: false
};

describe('admin model catalog repository', () => {
	it('requires a dedicated PostgreSQL database', () => {
		if (!testDatabaseUrl) {
			throw new Error('TEST_DATABASE_URL is required for admin model catalog tests');
		}
	});

	if (!testDatabaseUrl) return;

	let actorId: string;
	let pool: Pool;
	let repository: AdminRepository;
	let originalIntegration: { current_revision: string | null; lifecycle: 'paired' | 'unconfigured' };

	function modelInput(modelId: string, enabled = true) {
		return {
			capabilities,
			display_name: `Catalog ${modelId}`,
			enabled,
			model_id: modelId,
			reservation_bytes_per_output: 52_428_800
		};
	}

	async function catalogVersion(): Promise<number> {
		return (await repository.listModels()).catalog_version;
	}

	async function catalogState(): Promise<{ catalogVersion: number; enabledModelCount: number }> {
		const result = await pool.query<{ catalog_version: string; enabled_model_count: number }>(
			`SELECT catalog_version::text, enabled_model_count
			 FROM model_catalog_state
			 WHERE singleton = true`
		);
		const row = result.rows[0];
		if (!row) throw new Error('Model catalog state is unavailable');
		return {
			catalogVersion: Number(row.catalog_version),
			enabledModelCount: row.enabled_model_count
		};
	}

	beforeAll(async () => {
		pool = createDbPool(testDatabaseUrl, { max: 4 });
		await runMigrations(pool, { migrationsDir: 'migrations' });
		const integration = await pool.query<{
			current_revision: string | null;
			lifecycle: 'paired' | 'unconfigured';
		}>(
			`SELECT current_revision::text, lifecycle
			 FROM integration_control
			 WHERE singleton = true`
		);
		originalIntegration = integration.rows[0]!;
		actorId = randomUUID();
		await pool.query(
			`INSERT INTO user_profiles
			 (id, new_api_user_id, username, role, status, last_verified_at)
			 VALUES ($1, $2, $3, 100, 1, now())`,
			[
				actorId,
				(BigInt(Date.now()) * 1_000_000n + BigInt(Math.floor(Math.random() * 1_000))).toString(),
				`model-admin-${suffix}`
			]
		);
		repository = new AdminRepository(pool);
	});

	beforeEach(async () => {
		await pool.query(
			`UPDATE integration_control
			 SET lifecycle = 'paired', current_revision = $1
			 WHERE singleton = true`,
			[integrationRevision]
		);
		await pool.query('DELETE FROM model_capabilities WHERE model_id LIKE $1', [`${modelPrefix}%`]);
		await pool.query('DELETE FROM audit_logs WHERE actor_user_id = $1', [actorId]);
		await pool.query('DELETE FROM model_readiness_outbox WHERE integration_revision = $1', [
			integrationRevision
		]);
	});

	afterAll(async () => {
		if (!pool) return;
		await pool.query('DELETE FROM model_capabilities WHERE model_id LIKE $1', [`${modelPrefix}%`]);
		await pool.query('DELETE FROM audit_logs WHERE actor_user_id = $1', [actorId]);
		await pool.query('DELETE FROM model_readiness_outbox WHERE integration_revision = $1', [
			integrationRevision
		]);
		await pool.query(
			`UPDATE integration_control
			 SET lifecycle = $1, current_revision = $2
			 WHERE singleton = true`,
			[originalIntegration.lifecycle, originalIntegration.current_revision]
		);
		await pool.query('DELETE FROM user_profiles WHERE id = $1', [actorId]);
		await closeDbPool(pool);
	});

	it('creates a complete model, advances the catalog, audits it, and emits readiness', async () => {
		const baseState = await catalogState();
		const baseVersion = baseState.catalogVersion;
		const modelId = `${modelPrefix}-create`;
		const requestId = randomUUID();
		const created = await repository.createModel({
			actorId,
			expectedCatalogVersion: baseVersion,
			model: modelInput(modelId, false),
			requestId
		});

		expect(created.catalog_version).toBe(baseVersion + 1);
		expect(created.model).toMatchObject({ enabled: false, model_id: modelId });
		expect(await repository.listModels()).toMatchObject({
			catalog_version: baseVersion + 1,
			models: expect.arrayContaining([expect.objectContaining({ enabled: false, model_id: modelId })])
		});
		const audit = await pool.query<{
			action: string;
			after: Record<string, unknown>;
			before: Record<string, unknown>;
			request_id: string;
		}>(
			`SELECT action, after, before, request_id
			 FROM audit_logs
			 WHERE actor_user_id = $1 AND target_id = $2`,
			[actorId, modelId]
		);
		expect(audit.rows).toEqual([
			expect.objectContaining({
				action: 'model_capability.create',
				after: expect.objectContaining({
					catalog_version: baseVersion + 1,
					enabled: false,
					model_id: modelId
				}),
				before: {},
				request_id: requestId
			})
		]);
		const readiness = await pool.query<{
			catalog_version: string;
			enabled_model_count: number;
			integration_revision: string;
			ready: boolean;
		}>(
			`SELECT catalog_version::text, enabled_model_count,
			        integration_revision::text, ready
			 FROM model_readiness_outbox
			 WHERE integration_revision = $1 AND catalog_version = $2`,
			[integrationRevision, baseVersion + 1]
		);
		expect(readiness.rows).toEqual([
			{
				catalog_version: String(baseVersion + 1),
				enabled_model_count: baseState.enabledModelCount,
				integration_revision: String(integrationRevision),
				ready: baseState.enabledModelCount > 0
			}
		]);
	});

	it('returns a stable duplicate error without advancing the catalog or adding audit rows', async () => {
		const modelId = `${modelPrefix}-duplicate`;
		const first = await repository.createModel({
			actorId,
			expectedCatalogVersion: await catalogVersion(),
			model: modelInput(modelId),
			requestId: randomUUID()
		});
		await expect(
			repository.createModel({
				actorId,
				expectedCatalogVersion: first.catalog_version,
				model: modelInput(modelId),
				requestId: randomUUID()
			})
		).rejects.toBeInstanceOf(AdminModelAlreadyExistsError);
		expect(await catalogVersion()).toBe(first.catalog_version);
		expect(
			(await pool.query<{ count: string }>(
				`SELECT count(*)::text AS count
				 FROM audit_logs
				 WHERE actor_user_id = $1 AND target_id = $2`,
				[actorId, modelId]
			)).rows[0]?.count
		).toBe('1');
	});

	it('enforces PATCH catalog CAS before changing a model', async () => {
		const modelId = `${modelPrefix}-patch`;
		const baseState = await catalogState();
		const createRequestId = randomUUID();
		const created = await repository.createModel({
			actorId,
			expectedCatalogVersion: baseState.catalogVersion,
			model: modelInput(modelId, false),
			requestId: createRequestId
		});
		await expect(
			repository.updateModel({
				actorId,
				expectedCatalogVersion: created.catalog_version - 1,
				modelId,
				patch: { enabled: true },
				requestId: randomUUID()
			})
		).rejects.toBeInstanceOf(AdminModelCatalogVersionConflictError);
		expect(await catalogVersion()).toBe(created.catalog_version);

		const updateRequestId = randomUUID();
		const updated = await repository.updateModel({
			actorId,
			expectedCatalogVersion: created.catalog_version,
			modelId,
			patch: { display_name: 'Updated catalog model', enabled: true },
			requestId: updateRequestId
		});
			expect(updated).toMatchObject({
			catalog_version: created.catalog_version + 1,
			model: { display_name: 'Updated catalog model', enabled: true, model_id: modelId }
		});
		const audit = await pool.query<{ action: string; request_id: string }>(
			`SELECT action, request_id
			 FROM audit_logs
			 WHERE actor_user_id = $1 AND target_id = $2
			 ORDER BY created_at, id`,
			[actorId, modelId]
		);
		expect(audit.rows).toEqual([
			{ action: 'model_capability.create', request_id: createRequestId },
			{ action: 'model_capability.update', request_id: updateRequestId }
		]);
		const readiness = await pool.query<{
			catalog_version: string;
			enabled_model_count: number;
			ready: boolean;
		}>(
			`SELECT catalog_version::text, enabled_model_count, ready
			 FROM model_readiness_outbox
			 WHERE integration_revision = $1
			   AND catalog_version = ANY($2::bigint[])
			 ORDER BY catalog_version`,
			[integrationRevision, [created.catalog_version, updated.catalog_version]]
		);
		expect(readiness.rows).toEqual([
			{
				catalog_version: String(created.catalog_version),
				enabled_model_count: baseState.enabledModelCount,
				ready: baseState.enabledModelCount > 0
			},
			{
				catalog_version: String(updated.catalog_version),
				enabled_model_count: baseState.enabledModelCount + 1,
				ready: true
			}
		]);
	});

	it('serializes concurrent catalog writes so one expected version wins', async () => {
		const baseVersion = await catalogVersion();
		const modelIds = [`${modelPrefix}-race-a`, `${modelPrefix}-race-b`];
		const writes = await Promise.allSettled(
			modelIds.map((modelId) =>
				repository.createModel({
					actorId,
					expectedCatalogVersion: baseVersion,
					model: modelInput(modelId),
					requestId: randomUUID()
				})
			)
		);

		expect(writes.filter((write) => write.status === 'fulfilled')).toHaveLength(1);
		expect(writes.filter((write) => write.status === 'rejected')).toEqual([
			expect.objectContaining({ reason: expect.any(AdminModelCatalogVersionConflictError) })
		]);
		expect(await catalogVersion()).toBe(baseVersion + 1);
		expect(
			(await pool.query<{ count: string }>(
				'SELECT count(*)::text AS count FROM model_capabilities WHERE model_id = ANY($1::text[])',
				[modelIds]
			)).rows[0]?.count
		).toBe('1');
	});
});
