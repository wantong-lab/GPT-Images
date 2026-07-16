import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';

import { closeDbPool, createDbPool, runMigrations } from '../../../src/lib/server/db';
import type { NewApiTokenClient } from '../../../src/lib/server/new-api/token-client';
import { TokenRepository } from '../../../src/lib/server/token/repository';
import { TokenService } from '../../../src/lib/server/token/service';

const testDatabaseUrl = process.env.TEST_DATABASE_URL;

describe('Token PostgreSQL integration', () => {
	it('requires TEST_DATABASE_URL; Token integration tests never silently skip', () => {
		if (!testDatabaseUrl) {
			throw new Error(
				'TEST_DATABASE_URL is required for Token integration tests (start the independent image PostgreSQL service first)'
			);
		}
	});

	if (!testDatabaseUrl) return;

	let pool: Pool;
	let userId: string;
	const suffix = crypto.randomUUID();
	const enabledModel = `enabled-${suffix}`;
	const disabledModel = `disabled-${suffix}`;
	const missingModel = `missing-${suffix}`;
	const capabilities = {
		background: ['auto', 'transparent'],
		max_reference_images: 10,
		modes: ['generation', 'edit'],
		n: { default: 1, max: 4, min: 1 },
		output_format: ['png'],
		quality: ['auto', 'high'],
		schema_version: 1,
		size: ['1024x1024'],
		supports_mask: true
	};

	beforeAll(async () => {
		pool = createDbPool(testDatabaseUrl, { max: 2 });
		await runMigrations(pool, { migrationsDir: 'migrations' });
		const user = await pool.query<{ id: string }>(
			`INSERT INTO user_profiles
			 (new_api_user_id, username, role, status, last_verified_at)
			 VALUES ($1, $2, 1, 1, now()) RETURNING id`,
			[Date.now() * 1_000 + Math.floor(Math.random() * 900), `token-${suffix}`]
		);
		userId = user.rows[0]!.id;
		await pool.query(
			`INSERT INTO model_capabilities
			 (model_id, enabled, display_name, capabilities, reservation_bytes_per_output, updated_by)
			 VALUES
			 ($1, TRUE, 'Enabled model', $3::jsonb, 52428800, $4),
			 ($2, FALSE, 'Disabled model', $3::jsonb, 52428800, $4)`,
			[enabledModel, disabledModel, JSON.stringify(capabilities), userId]
		);
	});

	afterAll(async () => {
		await pool.query('DELETE FROM model_capabilities WHERE model_id = ANY($1::text[])', [
			[enabledModel, disabledModel]
		]);
		await pool.query('DELETE FROM user_profiles WHERE id = $1', [userId]);
		await closeDbPool(pool);
	});

	it('intersects New API models with enabled, schema-valid PostgreSQL capabilities', async () => {
		const repository = new TokenRepository(pool);
		const listModels = vi.fn().mockResolvedValue([disabledModel, missingModel, enabledModel]);
		const service = new TokenService(
			{ create: vi.fn().mockResolvedValue({ listModels } as unknown as NewApiTokenClient) },
			repository
		);

		await expect(service.listModels(7, 42)).resolves.toEqual([
			{
				capabilities,
				display_name: 'Enabled model',
				id: enabledModel,
				reservation_bytes_per_output: 52_428_800
			}
		]);
		expect(listModels).toHaveBeenCalledWith(7, 42);
	});
});
