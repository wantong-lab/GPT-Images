import type { Pool } from 'pg';

import { withTransaction } from '../db/transaction';

export const MODEL_READINESS_TTL_MS = 10 * 60 * 1_000;
export const MODEL_READINESS_HEARTBEAT_MS = 4 * 60 * 1_000;
export const MODEL_READINESS_DELIVERY_SAFETY_MS = 15_000;
export const MODEL_READINESS_TERMINAL_RETENTION_MS = 24 * 60 * 60 * 1_000;

const MAX_CLAIM_LIMIT = 100;
const DEFAULT_CLEANUP_LIMIT = 1_000;
const MAX_CLEANUP_LIMIT = 10_000;
const MAX_LEASE_MS = 30 * 60 * 1_000;

interface CatalogRow {
	catalog_version: string;
	enabled_model_count: number;
}

interface ControlRow {
	current_revision: string | null;
	lifecycle: 'paired' | 'unconfigured';
}

interface ClaimRow {
	attempt_count: number;
	catalog_version: string;
	enabled_model_count: number;
	event_id: string;
	integration_revision: string;
	ready: boolean;
	valid_until: Date;
	web_url: string;
}

export interface ModelReadinessClaim {
	attemptCount: number;
	catalogVersion: number;
	enabledModelCount: number;
	eventId: string;
	generatedAt: Date;
	integrationRevision: number;
	leaseOwner: string;
	ready: boolean;
	validUntil: Date;
	webUrl: string;
}

export type ModelReadinessRetryResult = 'failed' | 'retry' | 'stale';

function safeNonNegativeInteger(value: string | number, field: string): number {
	const parsed = typeof value === 'number' ? value : Number(value);
	if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`Invalid ${field}`);
	return parsed;
}

function safePositiveInteger(value: string | number, field: string): number {
	const parsed = safeNonNegativeInteger(value, field);
	if (parsed === 0) throw new Error(`Invalid ${field}`);
	return parsed;
}

function validDate(value: Date, field: string): Date {
	if (!(value instanceof Date) || !Number.isFinite(value.getTime())) throw new Error(`Invalid ${field}`);
	return value;
}

function leaseOwner(value: string): string {
	if (value.length < 1 || value.length > 255) throw new RangeError('Readiness lease owner is invalid');
	return value;
}

function claimLimit(value: number): number {
	if (!Number.isSafeInteger(value) || value < 1 || value > MAX_CLAIM_LIMIT) {
		throw new RangeError('Readiness claim limit is invalid');
	}
	return value;
}

function cleanupLimit(value: number): number {
	if (!Number.isSafeInteger(value) || value < 1 || value > MAX_CLEANUP_LIMIT) {
		throw new RangeError('Readiness cleanup limit is invalid');
	}
	return value;
}

function mapClaim(row: ClaimRow, owner: string): ModelReadinessClaim {
	const validUntil = validDate(row.valid_until, 'readiness validity');
	const enabledModelCount = safeNonNegativeInteger(
		row.enabled_model_count,
		'enabled model count'
	);
	if (row.ready !== (enabledModelCount > 0) || typeof row.web_url !== 'string' || !row.web_url) {
		throw new Error('Invalid readiness claim');
	}
	return {
		attemptCount: safePositiveInteger(row.attempt_count, 'readiness attempt count'),
		catalogVersion: safeNonNegativeInteger(row.catalog_version, 'model catalog version'),
		enabledModelCount,
		eventId: row.event_id,
		generatedAt: new Date(validUntil.getTime() - MODEL_READINESS_TTL_MS),
		integrationRevision: safePositiveInteger(
			row.integration_revision,
			'integration revision'
		),
		leaseOwner: owner,
		ready: row.ready,
		validUntil,
		webUrl: row.web_url
	};
}

export class ModelReadinessRepository {
	constructor(private readonly pool: Pool) {}

	async cleanupTerminal(nowValue = new Date(), limitValue = DEFAULT_CLEANUP_LIMIT): Promise<number> {
		const now = validDate(nowValue, 'readiness cleanup time');
		const limit = cleanupLimit(limitValue);
		const result = await this.pool.query(
			`WITH candidates AS (
			   SELECT readiness.event_id
			   FROM model_readiness_outbox AS readiness
			   WHERE readiness.state IN ('delivered', 'failed')
			     AND readiness.terminal_at < $1
			   ORDER BY readiness.terminal_at, readiness.event_id
			   LIMIT $2
			   FOR UPDATE OF readiness SKIP LOCKED
			 )
			 DELETE FROM model_readiness_outbox AS readiness
			 USING candidates
			 WHERE readiness.event_id = candidates.event_id`,
			[new Date(now.getTime() - MODEL_READINESS_TERMINAL_RETENTION_MS), limit]
		);
		return result.rowCount ?? 0;
	}

	async ensureHeartbeat(nowValue = new Date()): Promise<boolean> {
		const now = validDate(nowValue, 'heartbeat time');
		return withTransaction(this.pool, async (client) => {
			const catalogResult = await client.query<CatalogRow>(
				`SELECT catalog_version::text, enabled_model_count
				 FROM model_catalog_state
				 WHERE singleton = true
				 FOR UPDATE`
			);
			const catalog = catalogResult.rows[0];
			if (!catalog) throw new Error('Model catalog state is unavailable');
			const catalogVersion = safeNonNegativeInteger(
				catalog.catalog_version,
				'model catalog version'
			);
			const enabledModelCount = safeNonNegativeInteger(
				catalog.enabled_model_count,
				'enabled model count'
			);

			const controlResult = await client.query<ControlRow>(
				`SELECT lifecycle, current_revision::text
				 FROM integration_control
				 WHERE singleton = true
				 FOR SHARE`
			);
			const control = controlResult.rows[0];
			if (!control) throw new Error('Integration control is unavailable');
			if (control.lifecycle !== 'paired' || control.current_revision === null) return false;
			const revision = safePositiveInteger(control.current_revision, 'integration revision');
			const recent = await client.query(
				`SELECT 1
				 FROM model_readiness_outbox
				 WHERE integration_revision = $1 AND catalog_version = $2
				   AND valid_until > $3
				 LIMIT 1`,
				[revision, catalogVersion, new Date(now.getTime() + MODEL_READINESS_TTL_MS - MODEL_READINESS_HEARTBEAT_MS)]
			);
			if (recent.rowCount !== 0) return false;

			await client.query(
				`INSERT INTO model_readiness_outbox
				 (integration_revision, catalog_version, enabled_model_count, ready,
				  valid_until, next_attempt_at, created_at)
				 VALUES ($1, $2, $3, $4, $5, $6, $6)`,
				[
					revision,
					catalogVersion,
					enabledModelCount,
					enabledModelCount > 0,
					new Date(now.getTime() + MODEL_READINESS_TTL_MS),
					now
				]
			);
			return true;
		});
	}

	async sweepStale(nowValue = new Date()): Promise<number> {
		const now = validDate(nowValue, 'readiness sweep time');
		const result = await this.pool.query(
			`UPDATE model_readiness_outbox AS readiness
			 SET state = 'failed', next_attempt_at = 'infinity'::timestamptz,
			     lease_owner = NULL, lease_expires_at = NULL, terminal_at = $2
			 WHERE readiness.state IN ('pending', 'leased')
			   AND (
			     readiness.valid_until <= $1
			     OR NOT EXISTS (
			       SELECT 1 FROM current_integration_configuration AS current
			       WHERE current.revision = readiness.integration_revision
			     )
			   )`,
			[new Date(now.getTime() + MODEL_READINESS_DELIVERY_SAFETY_MS), now]
		);
		return result.rowCount ?? 0;
	}

	async claim(input: {
		leaseOwner: string;
		leaseUntil: Date;
		limit: number;
		now: Date;
	}): Promise<ModelReadinessClaim[]> {
		const owner = leaseOwner(input.leaseOwner);
		const now = validDate(input.now, 'readiness claim time');
		const leaseUntil = validDate(input.leaseUntil, 'readiness lease expiry');
		if (
			leaseUntil.getTime() <= now.getTime() ||
			leaseUntil.getTime() - now.getTime() > MAX_LEASE_MS
		) {
			throw new RangeError('Readiness lease duration is invalid');
		}
		const limit = claimLimit(input.limit);
		const result = await this.pool.query<ClaimRow>(
			`WITH candidates AS (
			   SELECT readiness.event_id
			   FROM model_readiness_outbox AS readiness
			   JOIN current_integration_configuration AS current
			     ON current.revision = readiness.integration_revision
			   WHERE readiness.valid_until > $1
			     AND (
			       (readiness.state = 'pending' AND readiness.next_attempt_at <= $2)
			       OR (readiness.state = 'leased' AND readiness.lease_expires_at <= $2)
			     )
			   ORDER BY readiness.catalog_version DESC, readiness.valid_until DESC, readiness.event_id
			   LIMIT $3
			   FOR UPDATE OF readiness SKIP LOCKED
			 ), claimed AS (
			   UPDATE model_readiness_outbox AS readiness
			   SET state = 'leased', attempt_count = readiness.attempt_count + 1,
			       lease_owner = $4, lease_expires_at = $5
			   FROM candidates
			   WHERE readiness.event_id = candidates.event_id
			   RETURNING readiness.event_id, readiness.integration_revision,
			             readiness.catalog_version, readiness.enabled_model_count,
			             readiness.ready, readiness.valid_until, readiness.attempt_count
			 )
			 SELECT claimed.event_id::text, claimed.integration_revision::text,
			        claimed.catalog_version::text, claimed.enabled_model_count,
			        claimed.ready, claimed.valid_until, claimed.attempt_count,
			        current.web_url
			 FROM claimed
			 JOIN current_integration_configuration AS current
			   ON current.revision = claimed.integration_revision
			 ORDER BY claimed.catalog_version DESC, claimed.valid_until DESC, claimed.event_id`,
			[
				new Date(now.getTime() + MODEL_READINESS_DELIVERY_SAFETY_MS),
				now,
				limit,
				owner,
				leaseUntil
			]
		);
		return result.rows.map((row) => mapClaim(row, owner));
	}

	async markDelivered(input: {
		eventId: string;
		leaseOwner: string;
		now: Date;
	}): Promise<boolean> {
		const result = await this.pool.query(
			`UPDATE model_readiness_outbox
			 SET state = 'delivered', delivered_at = $3,
			     lease_owner = NULL, lease_expires_at = NULL, terminal_at = $3
			 WHERE event_id = $1 AND state = 'leased' AND lease_owner = $2`,
			[input.eventId, leaseOwner(input.leaseOwner), validDate(input.now, 'delivery time')]
		);
		return result.rowCount === 1;
	}

	async scheduleRetry(input: {
		eventId: string;
		leaseOwner: string;
		nextAttemptAt: Date;
		now: Date;
	}): Promise<ModelReadinessRetryResult> {
		const nextAttemptAt = validDate(input.nextAttemptAt, 'readiness retry time');
		const now = validDate(input.now, 'readiness retry settlement time');
		const result = await this.pool.query<{ state: 'failed' | 'pending' }>(
			`UPDATE model_readiness_outbox
			 SET state = CASE
			       WHEN valid_until > ($3::timestamptz + interval '15 seconds') THEN 'pending'
			       ELSE 'failed'
			     END,
			     next_attempt_at = CASE
			       WHEN valid_until > ($3::timestamptz + interval '15 seconds') THEN $3::timestamptz
			       ELSE 'infinity'::timestamptz
			     END,
			     lease_owner = NULL, lease_expires_at = NULL,
			     terminal_at = CASE
			       WHEN valid_until > ($3::timestamptz + interval '15 seconds') THEN NULL::timestamptz
			       ELSE $4::timestamptz
			     END
			 WHERE event_id = $1 AND state = 'leased' AND lease_owner = $2
			 RETURNING state`,
			[input.eventId, leaseOwner(input.leaseOwner), nextAttemptAt, now]
		);
		const row = result.rows[0];
		if (!row) return 'stale';
		return row.state === 'pending' ? 'retry' : 'failed';
	}

	async markFailed(input: { eventId: string; leaseOwner: string; now: Date }): Promise<boolean> {
		const result = await this.pool.query(
			`UPDATE model_readiness_outbox
			 SET state = 'failed', next_attempt_at = 'infinity'::timestamptz,
			     lease_owner = NULL, lease_expires_at = NULL, terminal_at = $3
			 WHERE event_id = $1 AND state = 'leased' AND lease_owner = $2`,
			[input.eventId, leaseOwner(input.leaseOwner), validDate(input.now, 'failure time')]
		);
		return result.rowCount === 1;
	}
}
