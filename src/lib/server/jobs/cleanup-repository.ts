import type { Pool, PoolClient } from 'pg';

import { withTransaction } from '../db/transaction';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const USER_JOB_LOCK_NAMESPACE = 'image-job-user:';
const MAX_DB_BIGINT = 9_223_372_036_854_775_807n;
const MAX_CLEANUP_LIMIT = 1_000;
const MAX_LEASE_MS = 30 * 60 * 1_000;

export type CleanupFileKind = 'input' | 'result';
export type CleanupMaintenanceStream = 'orphan' | 'storage_account';

export interface CleanupClaim {
	attempt: number;
	id: string;
	jobId: string;
	kind: CleanupFileKind;
	sizeBytes: number;
	storageKey: string;
	userId: string;
}

export interface CleanupClaimInput {
	leaseDurationMs?: number;
	leaseId: string;
	limit?: number;
}

export interface DueCleanupResult {
	inputs: number;
	results: number;
}

export interface MaintenanceCursorClaim {
	cursor: string | null;
	leaseId: string;
	stream: CleanupMaintenanceStream;
}

export interface MaintenanceCursorClaimInput {
	leaseDurationMs?: number;
	leaseId: string;
	stream: CleanupMaintenanceStream;
}

export interface StorageAccountReconcilePage {
	discrepancies: StorageAccountDiscrepancy[];
	examined: number;
	failures: number;
	nextAfter: string | null;
}

export interface StorageAccountReconcilePageInput {
	after?: string | null;
	limit?: number;
}

export interface StorageAccountDiscrepancy {
	accountMissing: boolean;
	actualReservedBytes: number;
	actualResultBytes: number;
	actualTemporaryBytes: number;
	recordedReservedBytes: number;
	recordedResultBytes: number;
	recordedTemporaryBytes: number;
	expectedOverQuota: boolean;
	recordedOverQuota: boolean;
	userId: string;
}

export type CleanupRepositoryErrorCode =
	| 'INVALID_INPUT'
	| 'INVARIANT_VIOLATION'
	| 'UNAVAILABLE';

export class CleanupRepositoryError extends Error {
	constructor(
		readonly code: CleanupRepositoryErrorCode,
		message: string,
		cause?: unknown
	) {
		super(message, cause === undefined ? undefined : { cause });
		this.name = 'CleanupRepositoryError';
	}
}

interface CleanupRow {
	cleanup_attempts: number;
	id: string;
	job_id: string;
	size_bytes: string;
	storage_key: string;
	user_id: string;
}

interface TimedCleanupRow extends CleanupRow {
	next_cleanup_at: Date;
}

interface DueFileRow {
	expires_at: Date;
	id: string;
}

interface FileCandidate<T> {
	kind: CleanupFileKind;
	row: T;
}

interface FairSelection<T> {
	nextKind: CleanupFileKind;
	selected: FileCandidate<T>[];
}

interface LockedCleanupRow {
	cleanup_lease_id: string | null;
	delete_state: 'active' | 'deleted' | 'error' | 'pending';
	id: string;
	job_id: string;
	size_bytes: string;
	storage_key: string | null;
	user_id: string;
}

interface AccountRow {
	over_quota: boolean;
	reserved_bytes: string;
	result_bytes: string;
	temporary_bytes: string;
}

interface QuotaRow {
	mode: 'fixed' | 'inherit' | 'unlimited';
	quota_bytes: string | null;
}

interface DiscrepancyRow {
	account_missing: boolean;
	actual_reserved_bytes: string;
	actual_result_bytes: string;
	actual_temporary_bytes: string;
	recorded_reserved_bytes: string | null;
	recorded_result_bytes: string | null;
	recorded_temporary_bytes: string | null;
	expected_over_quota: boolean;
	recorded_over_quota: boolean | null;
	user_id: string;
}

interface ActualStorageRow {
	reserved_bytes: string;
	result_bytes: string;
	temporary_bytes: string;
}

interface MaintenanceCursorRow {
	cursor: string | null;
	lease_expires_at: Date | null;
	lease_id: string | null;
}

interface UserCursorRow {
	id: string;
}

function invalid(message: string): CleanupRepositoryError {
	return new CleanupRepositoryError('INVALID_INPUT', message);
}

function invariant(message: string): CleanupRepositoryError {
	return new CleanupRepositoryError('INVARIANT_VIOLATION', message);
}

function unavailable(error: unknown): CleanupRepositoryError {
	return new CleanupRepositoryError('UNAVAILABLE', 'Cleanup repository is unavailable', error);
}

function normalizeError(error: unknown): CleanupRepositoryError {
	return error instanceof CleanupRepositoryError ? error : unavailable(error);
}

function uuid(value: string, field: string): string {
	if (typeof value !== 'string' || !UUID_PATTERN.test(value)) throw invalid(`${field} is invalid`);
	return value;
}

function cleanupLimit(value: number | undefined): number {
	const selected = value ?? 100;
	if (!Number.isSafeInteger(selected) || selected < 1 || selected > MAX_CLEANUP_LIMIT) {
		throw invalid('cleanup limit is invalid');
	}
	return selected;
}

function leaseDuration(value: number | undefined): number {
	const selected = value ?? 120_000;
	if (!Number.isSafeInteger(selected) || selected < 1_000 || selected > MAX_LEASE_MS) {
		throw invalid('cleanup lease duration is invalid');
	}
	return selected;
}

function checkedNow(source: () => Date): Date {
	const value = source();
	if (!(value instanceof Date) || !Number.isFinite(value.getTime())) throw invalid('clock is invalid');
	return new Date(value.getTime());
}

function nonNegativeBigInt(value: string, field: string): bigint {
	if (!/^(?:0|[1-9]\d*)$/.test(value)) throw invariant(`${field} is invalid`);
	const parsed = BigInt(value);
	if (parsed > MAX_DB_BIGINT) throw invariant(`${field} is outside PostgreSQL bigint range`);
	return parsed;
}

function safeNumber(value: string, field: string): number {
	const parsed = nonNegativeBigInt(value, field);
	if (parsed > BigInt(Number.MAX_SAFE_INTEGER)) throw invariant(`${field} exceeds the safe integer range`);
	return Number(parsed);
}

function mapClaim(row: CleanupRow, kind: CleanupFileKind): CleanupClaim {
	if (!Number.isSafeInteger(row.cleanup_attempts) || row.cleanup_attempts < 1) {
		throw invariant('cleanup attempt is invalid');
	}
	return {
		attempt: row.cleanup_attempts,
		id: row.id,
		jobId: row.job_id,
		kind,
		sizeBytes: safeNumber(row.size_bytes, 'cleanup size'),
		storageKey: row.storage_key,
		userId: row.user_id
	};
}

function dueDate(value: Date, field: string): Date {
	if (!(value instanceof Date) || !Number.isFinite(value.getTime())) throw invariant(`${field} is invalid`);
	return value;
}

function fairSelection<T>(
	resultRows: readonly T[],
	inputRows: readonly T[],
	limit: number,
	initialKind: CleanupFileKind
): FairSelection<T> {
	const rows: Record<CleanupFileKind, readonly T[]> = { input: inputRows, result: resultRows };
	const offsets: Record<CleanupFileKind, number> = { input: 0, result: 0 };
	const selected: FileCandidate<T>[] = [];
	let nextKind = initialKind;
	while (selected.length < limit) {
		const otherKind: CleanupFileKind = nextKind === 'input' ? 'result' : 'input';
		const kind = offsets[nextKind] < rows[nextKind].length ? nextKind : otherKind;
		const row = rows[kind][offsets[kind]];
		if (!row) break;
		offsets[kind] += 1;
		selected.push({ kind, row });
		nextKind = kind === 'input' ? 'result' : 'input';
	}
	return { nextKind, selected };
}

async function lockSchedulerTurn(
	client: PoolClient,
	phase: 'claim' | 'schedule'
): Promise<CleanupFileKind> {
	const result = await client.query<{ next_kind: CleanupFileKind }>(
		'SELECT next_kind FROM cleanup_scheduler_turns WHERE phase = $1 FOR UPDATE',
		[phase]
	);
	const nextKind = result.rows[0]?.next_kind;
	if (nextKind !== 'input' && nextKind !== 'result') throw invariant('cleanup scheduler turn is missing');
	return nextKind;
}

async function updateSchedulerTurn(
	client: PoolClient,
	phase: 'claim' | 'schedule',
	nextKind: CleanupFileKind,
	now: Date
): Promise<void> {
	const result = await client.query(
		'UPDATE cleanup_scheduler_turns SET next_kind = $2, updated_at = $3 WHERE phase = $1',
		[phase, nextKind, now]
	);
	if (result.rowCount !== 1) throw invariant('cleanup scheduler turn changed while locked');
}

async function lockUser(client: PoolClient, userId: string): Promise<void> {
	await client.query(
		`SELECT pg_advisory_xact_lock(
		   hashtextextended($2 || $1::uuid::text, 0)
		 )`,
		[userId, USER_JOB_LOCK_NAMESPACE]
	);
}

async function accountPolicy(
	client: PoolClient,
	userId: string
): Promise<{ account: AccountRow; effectiveQuota: bigint | null }> {
	const accountResult = await client.query<AccountRow>(
		`SELECT result_bytes::text, temporary_bytes::text, reserved_bytes::text, over_quota
		 FROM storage_accounts
		 WHERE user_id = $1
		 FOR UPDATE`,
		[userId]
	);
	const account = accountResult.rows[0];
	if (!account) throw invariant('storage account is missing');
	const quotaResult = await client.query<QuotaRow>(
		`SELECT mode, quota_bytes::text
		 FROM user_storage_quotas
		 WHERE user_id = $1
		 FOR SHARE`,
		[userId]
	);
	const quota = quotaResult.rows[0];
	if (quota?.mode === 'unlimited') return { account, effectiveQuota: null };
	if (quota?.mode === 'fixed') {
		if (quota.quota_bytes === null) throw invariant('fixed quota is missing');
		return { account, effectiveQuota: nonNegativeBigInt(quota.quota_bytes, 'fixed quota') };
	}
	const setting = await client.query<{ value: unknown }>(
		"SELECT value FROM app_settings WHERE key = 'default_quota_bytes' FOR SHARE"
	);
	const value = setting.rows[0]?.value;
	if (!Number.isSafeInteger(value) || (value as number) < 0) throw invariant('default quota is invalid');
	return { account, effectiveQuota: BigInt(value as number) };
}

function cleanupTable(kind: CleanupFileKind): 'generated_images' | 'job_input_files' {
	return kind === 'result' ? 'generated_images' : 'job_input_files';
}

function maintenanceStream(value: CleanupMaintenanceStream): CleanupMaintenanceStream {
	if (value !== 'orphan' && value !== 'storage_account') throw invalid('maintenance stream is invalid');
	return value;
}

function maintenanceCursor(stream: CleanupMaintenanceStream, value: string | null): string | null {
	if (value === null) return null;
	if (stream === 'storage_account') return uuid(value, 'storage account cursor');
	if (
		typeof value !== 'string' ||
		value.length < 1 ||
		value.length > 1_024 ||
		[...value].some((character) => {
			const code = character.charCodeAt(0);
			return code < 32 || code === 127;
		})
	) {
		throw invalid('orphan cursor is invalid');
	}
	return value;
}

function mapDiscrepancy(row: DiscrepancyRow): StorageAccountDiscrepancy {
	return {
		accountMissing: row.account_missing,
		actualReservedBytes: safeNumber(row.actual_reserved_bytes, 'actual reserved bytes'),
		actualResultBytes: safeNumber(row.actual_result_bytes, 'actual result bytes'),
		actualTemporaryBytes: safeNumber(row.actual_temporary_bytes, 'actual temporary bytes'),
		expectedOverQuota: row.expected_over_quota,
		recordedReservedBytes: safeNumber(row.recorded_reserved_bytes ?? '0', 'recorded reserved bytes'),
		recordedResultBytes: safeNumber(row.recorded_result_bytes ?? '0', 'recorded result bytes'),
		recordedTemporaryBytes: safeNumber(
			row.recorded_temporary_bytes ?? '0',
			'recorded temporary bytes'
		),
		recordedOverQuota: row.recorded_over_quota ?? false,
		userId: row.user_id
	};
}

export class CleanupRepository {
	constructor(
		private readonly pool: Pool,
		private readonly now: () => Date = () => new Date()
	) {}

	async claimMaintenanceCursor(
		input: MaintenanceCursorClaimInput
	): Promise<MaintenanceCursorClaim | null> {
		const stream = maintenanceStream(input.stream);
		const leaseId = uuid(input.leaseId, 'maintenance lease ID');
		const duration = leaseDuration(input.leaseDurationMs);
		try {
			return await withTransaction(this.pool, async (client) => {
				const result = await client.query<MaintenanceCursorRow>(
					`SELECT cursor, lease_id, lease_expires_at
					 FROM cleanup_maintenance_cursors
					 WHERE stream = $1
					 FOR UPDATE`,
					[stream]
				);
				const row = result.rows[0];
				if (!row) throw invariant('maintenance cursor is missing');
				const now = checkedNow(this.now);
				if (
					row.lease_id !== null &&
					row.lease_expires_at !== null &&
					dueDate(row.lease_expires_at, 'maintenance lease expiry') > now
				) {
					return null;
				}
				const expiresAt = new Date(now.getTime() + duration);
				const claimed = await client.query(
					`UPDATE cleanup_maintenance_cursors
					 SET lease_id = $2, lease_expires_at = $3, updated_at = $4
					 WHERE stream = $1`,
					[stream, leaseId, expiresAt, now]
				);
				if (claimed.rowCount !== 1) throw invariant('maintenance cursor changed while locked');
				return {
					cursor: maintenanceCursor(stream, row.cursor),
					leaseId,
					stream
				};
			});
		} catch (error) {
			throw normalizeError(error);
		}
	}

	async renewMaintenanceCursor(
		claim: MaintenanceCursorClaim,
		leaseDurationMs?: number
	): Promise<boolean> {
		const stream = maintenanceStream(claim.stream);
		const leaseId = uuid(claim.leaseId, 'maintenance lease ID');
		const duration = leaseDuration(leaseDurationMs);
		try {
			return await withTransaction(this.pool, async (client) => {
				const result = await client.query<MaintenanceCursorRow>(
					`SELECT cursor, lease_id, lease_expires_at
					 FROM cleanup_maintenance_cursors
					 WHERE stream = $1
					 FOR UPDATE`,
					[stream]
				);
				const row = result.rows[0];
				const now = checkedNow(this.now);
				if (
					!row ||
					row.lease_id !== leaseId ||
					row.lease_expires_at === null ||
					dueDate(row.lease_expires_at, 'maintenance lease expiry') <= now
				) {
					return false;
				}
				const renewed = await client.query(
					`UPDATE cleanup_maintenance_cursors
					 SET lease_expires_at = $2, updated_at = $3
					 WHERE stream = $1 AND lease_id = $4`,
					[stream, new Date(now.getTime() + duration), now, leaseId]
				);
				return renewed.rowCount === 1;
			});
		} catch (error) {
			throw normalizeError(error);
		}
	}

	async advanceMaintenanceCursor(
		claim: MaintenanceCursorClaim,
		nextCursorValue: string | null
	): Promise<boolean> {
		const stream = maintenanceStream(claim.stream);
		const leaseId = uuid(claim.leaseId, 'maintenance lease ID');
		const nextCursor = maintenanceCursor(stream, nextCursorValue);
		try {
			return await withTransaction(this.pool, async (client) => {
				const result = await client.query<MaintenanceCursorRow>(
					`SELECT cursor, lease_id, lease_expires_at
					 FROM cleanup_maintenance_cursors
					 WHERE stream = $1
					 FOR UPDATE`,
					[stream]
				);
				const row = result.rows[0];
				const now = checkedNow(this.now);
				if (
					!row ||
					row.lease_id !== leaseId ||
					row.lease_expires_at === null ||
					dueDate(row.lease_expires_at, 'maintenance lease expiry') <= now
				) {
					return false;
				}
				const advanced = await client.query(
					`UPDATE cleanup_maintenance_cursors
					 SET cursor = $2, lease_id = NULL, lease_expires_at = NULL, updated_at = $3
					 WHERE stream = $1 AND lease_id = $4`,
					[stream, nextCursor, now, leaseId]
				);
				return advanced.rowCount === 1;
			});
		} catch (error) {
			throw normalizeError(error);
		}
	}

	async abandonMaintenanceCursor(claim: MaintenanceCursorClaim): Promise<boolean> {
		const stream = maintenanceStream(claim.stream);
		const leaseId = uuid(claim.leaseId, 'maintenance lease ID');
		const now = checkedNow(this.now);
		try {
			const result = await this.pool.query(
				`UPDATE cleanup_maintenance_cursors
				 SET lease_id = NULL, lease_expires_at = NULL, updated_at = $3
				 WHERE stream = $1 AND lease_id = $2`,
				[stream, leaseId, now]
			);
			return result.rowCount === 1;
		} catch (error) {
			throw normalizeError(error);
		}
	}

	async pruneExpiredRetrySourceLeases(limitValue = 1_000): Promise<number> {
		const selectedLimit = cleanupLimit(limitValue);
		const now = checkedNow(this.now);
		try {
			const result = await this.pool.query(
				`WITH expired AS (
				   SELECT lease_id
				   FROM job_input_read_leases
				   WHERE expires_at <= $1
				   ORDER BY expires_at, lease_id
				   LIMIT $2
				   FOR UPDATE SKIP LOCKED
				 )
				 DELETE FROM job_input_read_leases l
				 USING expired e
				 WHERE l.lease_id = e.lease_id`,
				[now, selectedLimit]
			);
			return result.rowCount ?? 0;
		} catch (error) {
			throw normalizeError(error);
		}
	}

	async scheduleDue(limitValue = 1_000): Promise<DueCleanupResult> {
		const selectedLimit = cleanupLimit(limitValue);
		try {
			return await withTransaction(this.pool, async (client) => {
				const initialKind = await lockSchedulerTurn(client, 'schedule');
				const now = checkedNow(this.now);
				const resultCandidates = await client.query<DueFileRow>(
					`SELECT id, expires_at
					 FROM generated_images
					 WHERE delete_state = 'active' AND expires_at IS NOT NULL AND expires_at <= $1
					 ORDER BY expires_at, id
					 LIMIT $2
					 FOR UPDATE SKIP LOCKED`,
					[now, selectedLimit]
				);
				const inputCandidates = await client.query<DueFileRow>(
					`SELECT id, expires_at
					 FROM job_input_files
					 WHERE delete_state = 'active' AND expires_at IS NOT NULL AND expires_at <= $1
					   AND (retry_read_lease_expires_at IS NULL OR retry_read_lease_expires_at <= $1)
					 ORDER BY expires_at, id
					 LIMIT $2
					 FOR UPDATE SKIP LOCKED`,
					[now, selectedLimit]
				);
				for (const row of resultCandidates.rows) dueDate(row.expires_at, 'result expiry');
				for (const row of inputCandidates.rows) dueDate(row.expires_at, 'input expiry');
				const selection = fairSelection(
					resultCandidates.rows,
					inputCandidates.rows,
					selectedLimit,
					initialKind
				);
				const selected = selection.selected;
				const resultIds = selected.filter((item) => item.kind === 'result').map((item) => item.row.id);
				const inputIds = selected.filter((item) => item.kind === 'input').map((item) => item.row.id);

				let results = 0;
				if (resultIds.length > 0) {
					const marked = await client.query<{ id: string }>(
						`WITH marked AS (
						   UPDATE generated_images
						   SET delete_state = 'pending', next_cleanup_at = $1,
						       cleanup_lease_id = NULL, cleanup_lease_expires_at = NULL,
						       updated_at = $1
						   WHERE id = ANY($2::uuid[]) AND delete_state = 'active'
						   RETURNING id
						 )
						 INSERT INTO audit_logs
						  (actor_user_id, action, target_type, target_id, request_id)
						 SELECT NULL, 'retention.cleanup', 'image', id::text, $3
						 FROM marked
						 RETURNING target_id AS id`,
						[now, resultIds, `system-retention-${now.toISOString()}`]
					);
					results = marked.rows.length;
				}
				let inputs = 0;
				if (inputIds.length > 0) {
					const marked = await client.query<{ id: string }>(
						`UPDATE job_input_files
						 SET delete_state = 'pending', next_cleanup_at = $1,
						     cleanup_lease_id = NULL, cleanup_lease_expires_at = NULL,
						     updated_at = $1
						 WHERE id = ANY($2::uuid[]) AND delete_state = 'active'
						   AND (retry_read_lease_expires_at IS NULL OR retry_read_lease_expires_at <= $1)
						 RETURNING id`,
						[now, inputIds]
					);
					inputs = marked.rows.length;
				}
				if (inputs + results !== selected.length) throw invariant('due cleanup selection changed while locked');
				await updateSchedulerTurn(client, 'schedule', selection.nextKind, now);
				return { inputs, results };
			});
		} catch (error) {
			throw normalizeError(error);
		}
	}

	async claim(input: CleanupClaimInput): Promise<CleanupClaim[]> {
		const leaseId = uuid(input.leaseId, 'leaseId');
		const selectedLimit = cleanupLimit(input.limit);
		const duration = leaseDuration(input.leaseDurationMs);
		try {
			return await withTransaction(this.pool, async (client) => {
				const initialKind = await lockSchedulerTurn(client, 'claim');
				const now = checkedNow(this.now);
				const expiresAt = new Date(now.getTime() + duration);
				const resultCandidates = await client.query<TimedCleanupRow>(
					`SELECT id, job_id, user_id, storage_key, size_bytes::text,
					        cleanup_attempts, next_cleanup_at
					 FROM generated_images
						 WHERE delete_state IN ('pending', 'error')
						   AND next_cleanup_at <= $1
						   AND (cleanup_lease_expires_at IS NULL OR cleanup_lease_expires_at <= $1)
					 ORDER BY next_cleanup_at, id
					 LIMIT $2
					 FOR UPDATE SKIP LOCKED`,
					[now, selectedLimit]
				);
				const inputCandidates = await client.query<TimedCleanupRow>(
					`SELECT id, job_id, user_id, storage_key, size_bytes::text,
					        cleanup_attempts, next_cleanup_at
					 FROM job_input_files
						 WHERE delete_state IN ('pending', 'error')
						   AND next_cleanup_at <= $1
						   AND (cleanup_lease_expires_at IS NULL OR cleanup_lease_expires_at <= $1)
						   AND (retry_read_lease_expires_at IS NULL OR retry_read_lease_expires_at <= $1)
					 ORDER BY next_cleanup_at, id
					 LIMIT $2
					 FOR UPDATE SKIP LOCKED`,
					[now, selectedLimit]
				);
				for (const row of resultCandidates.rows) dueDate(row.next_cleanup_at, 'result cleanup time');
				for (const row of inputCandidates.rows) dueDate(row.next_cleanup_at, 'input cleanup time');
				const selection = fairSelection(
					resultCandidates.rows,
					inputCandidates.rows,
					selectedLimit,
					initialKind
				);
				const selected = selection.selected;
				const resultIds = selected.filter((item) => item.kind === 'result').map((item) => item.row.id);
				const inputIds = selected.filter((item) => item.kind === 'input').map((item) => item.row.id);
				const claimed = new Map<string, CleanupClaim>();
				if (resultIds.length > 0) {
					const rows = await client.query<CleanupRow>(
						`UPDATE generated_images
							 SET delete_state = 'pending', cleanup_attempts = cleanup_attempts + 1,
							     cleanup_lease_id = $2, cleanup_lease_expires_at = $3,
							     cleanup_error_code = NULL, updated_at = $1
						 WHERE id = ANY($4::uuid[]) AND delete_state IN ('pending', 'error')
						 RETURNING id, job_id, user_id, storage_key,
						           size_bytes::text, cleanup_attempts`,
						[now, leaseId, expiresAt, resultIds]
					);
					for (const row of rows.rows) claimed.set(`result:${row.id}`, mapClaim(row, 'result'));
				}
				if (inputIds.length > 0) {
					const rows = await client.query<CleanupRow>(
						`UPDATE job_input_files
							 SET delete_state = 'pending', cleanup_attempts = cleanup_attempts + 1,
							     cleanup_lease_id = $2, cleanup_lease_expires_at = $3,
							     cleanup_error_code = NULL, updated_at = $1
						 WHERE id = ANY($4::uuid[]) AND delete_state IN ('pending', 'error')
						   AND (retry_read_lease_expires_at IS NULL OR retry_read_lease_expires_at <= $1)
						 RETURNING id, job_id, user_id, storage_key,
						           size_bytes::text, cleanup_attempts`,
						[now, leaseId, expiresAt, inputIds]
					);
					for (const row of rows.rows) claimed.set(`input:${row.id}`, mapClaim(row, 'input'));
				}
				const claims = selected.map((item) => {
					const claim = claimed.get(`${item.kind}:${item.row.id}`);
					if (!claim) throw invariant('cleanup selection changed while locked');
					return claim;
				});
				await updateSchedulerTurn(client, 'claim', selection.nextKind, now);
				return claims;
			});
		} catch (error) {
			throw normalizeError(error);
		}
	}

	async renew(claim: CleanupClaim, leaseIdValue: string, leaseDurationMs?: number): Promise<boolean> {
		const leaseId = uuid(leaseIdValue, 'leaseId');
		const id = uuid(claim.id, 'cleanup id');
		const duration = leaseDuration(leaseDurationMs);
		const now = checkedNow(this.now);
		const expiresAt = new Date(now.getTime() + duration);
		const table = cleanupTable(claim.kind);
		try {
			const result = await this.pool.query(
				`UPDATE ${table}
				 SET cleanup_lease_expires_at = $3, updated_at = $4
				 WHERE id = $1 AND cleanup_lease_id = $2 AND delete_state = 'pending'`,
				[id, leaseId, expiresAt, now]
			);
			return result.rowCount === 1;
		} catch (error) {
			throw normalizeError(error);
		}
	}

	async complete(claim: CleanupClaim, leaseIdValue: string): Promise<boolean> {
		const leaseId = uuid(leaseIdValue, 'leaseId');
		const id = uuid(claim.id, 'cleanup id');
		const userId = uuid(claim.userId, 'cleanup userId');
		const jobId = uuid(claim.jobId, 'cleanup jobId');
		const table = cleanupTable(claim.kind);
		const now = checkedNow(this.now);
		try {
			return await withTransaction(this.pool, async (client) => {
				await lockUser(client, userId);
				const rowResult = await client.query<LockedCleanupRow>(
					`SELECT id, job_id, user_id, storage_key, size_bytes::text,
					        delete_state, cleanup_lease_id
					 FROM ${table}
					 WHERE id = $1
					 FOR UPDATE`,
					[id]
				);
				const row = rowResult.rows[0];
				if (!row || row.delete_state === 'deleted') return false;
				if (
					row.cleanup_lease_id !== leaseId ||
					row.user_id !== userId ||
					row.job_id !== jobId ||
					row.storage_key !== claim.storageKey
				) {
					return false;
				}
				const size = nonNegativeBigInt(row.size_bytes, 'cleanup size');
				if (size !== BigInt(claim.sizeBytes)) throw invariant('cleanup size changed');
				const { account, effectiveQuota } = await accountPolicy(client, userId);
				const resultBytes = nonNegativeBigInt(account.result_bytes, 'account result bytes');
				const temporaryBytes = nonNegativeBigInt(account.temporary_bytes, 'account temporary bytes');
				const reservedBytes = nonNegativeBigInt(account.reserved_bytes, 'account reserved bytes');
				const current = claim.kind === 'result' ? resultBytes : temporaryBytes;
				if (current < size) throw invariant('storage account is lower than cleanup size');
				const nextResult = claim.kind === 'result' ? resultBytes - size : resultBytes;
				const nextTemporary = claim.kind === 'input' ? temporaryBytes - size : temporaryBytes;
				const total = nextResult + nextTemporary + reservedBytes;
				if (total > MAX_DB_BIGINT) throw invariant('storage account total overflows');
				const overQuota = effectiveQuota === null ? false : total > effectiveQuota;
				const accountUpdate = await client.query(
					`UPDATE storage_accounts
					 SET result_bytes = $2::bigint, temporary_bytes = $3::bigint,
					     over_quota = $4
					 WHERE user_id = $1`,
					[userId, nextResult.toString(), nextTemporary.toString(), overQuota]
				);
				if (accountUpdate.rowCount !== 1) throw invariant('storage account changed while locked');
					const completed = await client.query(
						`UPDATE ${table}
						 SET delete_state = 'deleted', storage_key = NULL, deleted_at = $3,
						     next_cleanup_at = NULL, cleanup_lease_id = NULL,
						     cleanup_lease_expires_at = NULL, cleanup_error_code = NULL,
						     ${claim.kind === 'input' ? 'retry_read_lease_expires_at = NULL,' : ''}
						     updated_at = $3
					 WHERE id = $1 AND cleanup_lease_id = $2
					   AND delete_state IN ('pending', 'error')`,
					[id, leaseId, now]
				);
				if (completed.rowCount !== 1) throw invariant('cleanup lease changed while locked');
				const outstanding = await client.query<{ count: string }>(
					`SELECT (
					   (SELECT count(*) FROM generated_images
					    WHERE job_id = $1 AND delete_state <> 'deleted')
					   +
					   (SELECT count(*) FROM job_input_files
					    WHERE job_id = $1 AND delete_state <> 'deleted')
					 )::text AS count`,
					[jobId]
				);
				if (nonNegativeBigInt(outstanding.rows[0]?.count ?? '0', 'outstanding cleanup count') === 0n) {
					await client.query(
						`UPDATE image_jobs SET prompt = NULL, params = NULL
						 WHERE id = $1 AND hidden_at IS NOT NULL`,
						[jobId]
					);
				}
				return true;
			});
		} catch (error) {
			throw normalizeError(error);
		}
	}

	async fail(claim: CleanupClaim, leaseIdValue: string, retryDelayMs: number): Promise<boolean> {
		const leaseId = uuid(leaseIdValue, 'leaseId');
		const id = uuid(claim.id, 'cleanup id');
		if (!Number.isSafeInteger(retryDelayMs) || retryDelayMs < 1_000 || retryDelayMs > 86_400_000) {
			throw invalid('cleanup retry delay is invalid');
		}
		const now = checkedNow(this.now);
		const next = new Date(now.getTime() + retryDelayMs);
		const table = cleanupTable(claim.kind);
		try {
			const result = await this.pool.query(
				`UPDATE ${table}
				 SET delete_state = 'error', next_cleanup_at = $3,
				     cleanup_lease_id = NULL, cleanup_lease_expires_at = NULL,
				     cleanup_error_code = 'STORAGE_DELETE_FAILED', updated_at = $4
				 WHERE id = $1 AND cleanup_lease_id = $2
				   AND delete_state = 'pending'`,
				[id, leaseId, next, now]
			);
			return result.rowCount === 1;
		} catch (error) {
			throw normalizeError(error);
		}
	}

	async referencedKeys(keys: readonly string[]): Promise<Set<string>> {
		if (!Array.isArray(keys) || keys.length > MAX_CLEANUP_LIMIT) throw invalid('storage key batch is invalid');
		if (keys.length === 0) return new Set();
		try {
			const result = await this.pool.query<{ storage_key: string }>(
				`SELECT storage_key
				 FROM generated_images
				 WHERE storage_key = ANY($1::text[])
				 UNION
				 SELECT storage_key
				 FROM job_input_files
				 WHERE storage_key = ANY($1::text[])`,
				[keys]
			);
			return new Set(result.rows.map((row) => row.storage_key));
		} catch (error) {
			throw normalizeError(error);
		}
	}

	async findStorageAccountDiscrepancies(limitValue = 100): Promise<StorageAccountDiscrepancy[]> {
		const selectedLimit = cleanupLimit(limitValue);
		try {
			const users = await this.userCursorPage(null, selectedLimit);
			return await this.findDiscrepanciesForUsers(users.rows.map((row) => row.id));
		} catch (error) {
			throw normalizeError(error);
		}
	}

	async reconcileStorageAccounts(limitValue = 100): Promise<StorageAccountDiscrepancy[]> {
		const candidates = await this.findStorageAccountDiscrepancies(limitValue);
		return this.reconcileCandidates(candidates);
	}

	async reconcileStorageAccountsPage(
		input: StorageAccountReconcilePageInput = {}
	): Promise<StorageAccountReconcilePage> {
		const selectedLimit = cleanupLimit(input.limit);
		const after = input.after == null ? null : uuid(input.after, 'storage account cursor');
		try {
			const users = await this.userCursorPage(after, selectedLimit);
			const candidates = await this.findDiscrepanciesForUsers(users.rows.map((row) => row.id));
			const discrepancies: StorageAccountDiscrepancy[] = [];
			let failures = 0;
			for (const candidate of candidates) {
				try {
					discrepancies.push(...(await this.reconcileCandidates([candidate])));
				} catch {
					failures += 1;
				}
			}
			const last = users.rows.at(-1)?.id ?? null;
			return {
				discrepancies,
				examined: users.rows.length,
				failures,
				nextAfter: users.rows.length === selectedLimit ? last : null
			};
		} catch (error) {
			throw normalizeError(error);
		}
	}

	private async userCursorPage(after: string | null, limit: number) {
		return this.pool.query<UserCursorRow>(
			`SELECT id
			 FROM user_profiles
			 WHERE $1::uuid IS NULL OR id > $1::uuid
			 ORDER BY id
			 LIMIT $2`,
			[after, limit]
		);
	}

	private async findDiscrepanciesForUsers(
		userIds: readonly string[]
	): Promise<StorageAccountDiscrepancy[]> {
		if (userIds.length === 0) return [];
		const result = await this.pool.query<DiscrepancyRow>(
			`WITH actual AS (
			   SELECT p.id AS user_id,
			          COALESCE((SELECT sum(i.size_bytes)
			                    FROM generated_images i
			                    WHERE i.user_id = p.id AND i.storage_key IS NOT NULL), 0) AS result_bytes,
			          COALESCE((SELECT sum(f.size_bytes)
			                    FROM job_input_files f
			                    WHERE f.user_id = p.id AND f.storage_key IS NOT NULL), 0) AS temporary_bytes,
			          COALESCE((SELECT sum(j.reservation_bytes)
			                    FROM image_jobs j
			                    WHERE j.user_id = p.id AND j.status IN ('queued', 'processing')), 0) AS reserved_bytes
			   FROM user_profiles p
			   WHERE p.id = ANY($1::uuid[])
			 ), expected AS (
			   SELECT a.*,
			          CASE
			            WHEN q.mode = 'unlimited' THEN false
			            WHEN q.mode = 'fixed' THEN
			              a.result_bytes + a.temporary_bytes + a.reserved_bytes > q.quota_bytes
			            ELSE
			              a.result_bytes + a.temporary_bytes + a.reserved_bytes >
			              (SELECT value::text::bigint FROM app_settings WHERE key = 'default_quota_bytes')
			          END AS over_quota
			   FROM actual a
			   LEFT JOIN user_storage_quotas q ON q.user_id = a.user_id
			 )
			 SELECT a.user_id,
			        s.user_id IS NULL AS account_missing,
			        s.result_bytes::text AS recorded_result_bytes,
			        s.temporary_bytes::text AS recorded_temporary_bytes,
			        s.reserved_bytes::text AS recorded_reserved_bytes,
			        s.over_quota AS recorded_over_quota,
			        a.result_bytes::text AS actual_result_bytes,
			        a.temporary_bytes::text AS actual_temporary_bytes,
			        a.reserved_bytes::text AS actual_reserved_bytes,
			        a.over_quota AS expected_over_quota
			 FROM expected a
			 LEFT JOIN storage_accounts s ON s.user_id = a.user_id
			 WHERE s.user_id IS NULL
			    OR (s.result_bytes, s.temporary_bytes, s.reserved_bytes)
			       IS DISTINCT FROM (a.result_bytes, a.temporary_bytes, a.reserved_bytes)
			    OR s.over_quota IS DISTINCT FROM a.over_quota
			 ORDER BY a.user_id`,
			[userIds]
		);
		return result.rows.map(mapDiscrepancy);
	}

	private async reconcileCandidates(
		candidates: readonly StorageAccountDiscrepancy[]
	): Promise<StorageAccountDiscrepancy[]> {
		const reconciled: StorageAccountDiscrepancy[] = [];
		try {
			for (const candidate of candidates) {
				const repaired = await withTransaction(this.pool, async (client) => {
					await lockUser(client, candidate.userId);
					const inserted = await client.query(
						`INSERT INTO storage_accounts (user_id)
						 VALUES ($1)
						 ON CONFLICT (user_id) DO NOTHING
						 RETURNING user_id`,
						[candidate.userId]
					);
					const accountWasMissing = inserted.rowCount === 1;
					const { account, effectiveQuota } = await accountPolicy(client, candidate.userId);
					const actualResult = await client.query<ActualStorageRow>(
						`SELECT
						   COALESCE((SELECT sum(i.size_bytes) FROM generated_images i
						             WHERE i.user_id = $1 AND i.storage_key IS NOT NULL), 0)::text AS result_bytes,
						   COALESCE((SELECT sum(f.size_bytes) FROM job_input_files f
						             WHERE f.user_id = $1 AND f.storage_key IS NOT NULL), 0)::text AS temporary_bytes,
						   COALESCE((SELECT sum(j.reservation_bytes) FROM image_jobs j
						             WHERE j.user_id = $1 AND j.status IN ('queued', 'processing')), 0)::text AS reserved_bytes`,
						[candidate.userId]
					);
					const actual = actualResult.rows[0];
					if (!actual) throw invariant('authoritative storage totals are missing');
					const actualResultBytes = nonNegativeBigInt(actual.result_bytes, 'actual result bytes');
					const actualTemporaryBytes = nonNegativeBigInt(
						actual.temporary_bytes,
						'actual temporary bytes'
					);
					const actualReservedBytes = nonNegativeBigInt(actual.reserved_bytes, 'actual reserved bytes');
					const recordedResultBytes = nonNegativeBigInt(account.result_bytes, 'recorded result bytes');
					const recordedTemporaryBytes = nonNegativeBigInt(
						account.temporary_bytes,
						'recorded temporary bytes'
					);
					const recordedReservedBytes = nonNegativeBigInt(
						account.reserved_bytes,
						'recorded reserved bytes'
					);
					const total = actualResultBytes + actualTemporaryBytes + actualReservedBytes;
					if (total > MAX_DB_BIGINT) throw invariant('storage account total overflows');
					const overQuota = effectiveQuota === null ? false : total > effectiveQuota;
					const now = checkedNow(this.now);
					if (
						actualResultBytes === recordedResultBytes &&
						actualTemporaryBytes === recordedTemporaryBytes &&
						actualReservedBytes === recordedReservedBytes &&
						overQuota === account.over_quota &&
						!accountWasMissing
					) {
						return null;
					}
					const updated = await client.query(
						`UPDATE storage_accounts
						 SET result_bytes = $2::bigint, temporary_bytes = $3::bigint,
						     reserved_bytes = $4::bigint, over_quota = $5, updated_at = $6
						 WHERE user_id = $1`,
						[
							candidate.userId,
							actualResultBytes.toString(),
							actualTemporaryBytes.toString(),
							actualReservedBytes.toString(),
							overQuota,
							now
						]
					);
					if (updated.rowCount !== 1) throw invariant('storage account changed while locked');
					await client.query(
						`INSERT INTO audit_logs
						 (actor_user_id, action, target_type, target_id, before, after, request_id)
						 VALUES (
						   NULL, 'storage.reconcile', 'user', $1,
						   jsonb_build_object(
						     'result_bytes', $2::text, 'temporary_bytes', $3::text,
						     'reserved_bytes', $4::text, 'over_quota', $5::boolean
						   ),
						   jsonb_build_object(
						     'result_bytes', $6::text, 'temporary_bytes', $7::text,
						     'reserved_bytes', $8::text, 'over_quota', $9::boolean
						   ),
						   $10
						 )`,
						[
							candidate.userId,
							recordedResultBytes.toString(),
							recordedTemporaryBytes.toString(),
							recordedReservedBytes.toString(),
							account.over_quota,
							actualResultBytes.toString(),
							actualTemporaryBytes.toString(),
							actualReservedBytes.toString(),
							overQuota,
							`system-storage-reconcile-${now.toISOString()}`
						]
					);
					return {
						accountMissing: accountWasMissing,
						actualReservedBytes: safeNumber(actual.reserved_bytes, 'actual reserved bytes'),
						actualResultBytes: safeNumber(actual.result_bytes, 'actual result bytes'),
						actualTemporaryBytes: safeNumber(actual.temporary_bytes, 'actual temporary bytes'),
						expectedOverQuota: overQuota,
						recordedReservedBytes: safeNumber(account.reserved_bytes, 'recorded reserved bytes'),
						recordedResultBytes: safeNumber(account.result_bytes, 'recorded result bytes'),
						recordedTemporaryBytes: safeNumber(
							account.temporary_bytes,
							'recorded temporary bytes'
						),
						recordedOverQuota: account.over_quota,
						userId: candidate.userId
					} satisfies StorageAccountDiscrepancy;
				});
				if (repaired) reconciled.push(repaired);
			}
			return reconciled;
		} catch (error) {
			throw normalizeError(error);
		}
	}
}
