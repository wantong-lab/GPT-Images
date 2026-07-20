import type { Pool, PoolClient } from 'pg';

import { withTransaction } from '../db/transaction';

const MAX_SAFE_BYTES = 9_007_199_254_740_991n;
const USER_JOB_LOCK_NAMESPACE = 'image-job-user:';
const GLOBAL_RETRY_COPY_LOCK_NAMESPACE = 'image-job-retry-copy-global';
const GLOBAL_RETRY_COPY_LIMIT = 2;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_RETRY_SOURCE_LEASE_MS = 30 * 60 * 1_000;

export type SubmissionMode = 'edit' | 'generation';
export type SourceCopyPurpose = 'regenerate' | 'retry';
export type SubmissionJobStatus =
	| 'cancelled'
	| 'failed'
	| 'processing'
	| 'queued'
	| 'succeeded'
	| 'uncertain';

export interface SubmissionInputFile {
	height: number;
	id: string;
	kind: 'mask' | 'reference';
	mimeType: string;
	originalName: string;
	position: number;
	sha256: Uint8Array;
	sizeBytes: number;
	storageKey: string;
	width: number;
}

export interface SubmitImageJobInput {
	conversationId: string | null;
	expectedModelCapabilities: Readonly<Record<string, unknown>>;
	idempotencyKey: string;
	inputFiles: SubmissionInputFile[];
	jobId: string;
	mode: SubmissionMode;
	model: string;
	params: Readonly<Record<string, unknown>>;
	prompt: string | null;
	requestFingerprint: Uint8Array;
	requestedOutputs: number;
	retryOfJobId: string | null;
	sourceCopyPurpose?: SourceCopyPurpose | null;
	retrySourceFingerprint?: Uint8Array | null;
	retrySourceLeaseId?: string | null;
	tokenId: number;
	userId: string;
}

export interface SubmittedImageJob {
	conversationId: string;
	createdAt: Date;
	id: string;
	reservationBytes: number;
	status: SubmissionJobStatus;
}

export type SubmissionResult = Readonly<{
	job: SubmittedImageJob;
	kind: 'created' | 'replay';
}>;

export type IdempotencyLookupResult =
	| Readonly<{ kind: 'conflict' }>
	| Readonly<{ job: SubmittedImageJob; kind: 'match' }>
	| Readonly<{ kind: 'missing' }>;

export interface RetrySourceInputFile {
	deleteState: 'active' | 'deleted' | 'error' | 'pending';
	expiresAt: Date | null;
	height: number;
	id: string;
	kind: 'mask' | 'reference';
	mimeType: string;
	originalName: string;
	position: number;
	sha256: Uint8Array;
	sizeBytes: number;
	storageKey: string;
	width: number;
}

export interface RetrySourceJob {
	conversationId: string;
	id: string;
	inputFiles: RetrySourceInputFile[];
	mode: SubmissionMode;
	model: string;
	params: Readonly<Record<string, unknown>>;
	prompt: string;
	requestFingerprint: Uint8Array;
	requestedOutputs: number;
	status: 'failed' | 'succeeded' | 'uncertain';
	tokenId: number;
}

export interface RetrySourceLease {
	expiresAt: Date;
	leaseId: string;
	source: RetrySourceJob;
}

export interface RetrySourceLeaseInput {
	leaseDurationMs: number;
	leaseId: string;
	sourceCopyPurpose: SourceCopyPurpose;
	sourceJobId: string;
	userId: string;
}

export interface AcquireRetrySourceLeaseInput extends RetrySourceLeaseInput {
	idempotencyKey: string;
}

export type RetrySourcePreflightResult =
	| Readonly<{ job: SubmittedImageJob; kind: 'replay' }>
	| Readonly<{ kind: 'lease'; lease: RetrySourceLease }>;

export type SubmissionRepositoryErrorCode =
	| 'COMMIT_OUTCOME_UNKNOWN'
	| 'IDEMPOTENCY_CONFLICT'
	| 'INTEGRATION_UNAVAILABLE'
	| 'OUTPUT_LIMIT_EXCEEDED'
	| 'POLICY_CHANGED'
	| 'QUEUE_LIMIT_REACHED'
	| 'QUOTA_EXCEEDED'
	| 'RETRY_COPY_BUSY'
	| 'RETRY_INPUTS_UNAVAILABLE'
	| 'RETRY_INVALID_STATE'
	| 'RETRY_NOT_FOUND'
	| 'SERVICE_PAUSED'
	| 'UNAVAILABLE'
	| 'USER_DISABLED';

export type StagedFileDisposition = 'delete' | 'retain';

export class SubmissionRepositoryError extends Error {
	readonly code: SubmissionRepositoryErrorCode;
	readonly details: Readonly<Record<string, number | string>>;
	readonly stagedFileDisposition: StagedFileDisposition;

	constructor(
		code: SubmissionRepositoryErrorCode,
		message: string,
		options: {
			cause?: unknown;
			details?: Readonly<Record<string, number | string>>;
			stagedFileDisposition?: StagedFileDisposition;
		} = {}
	) {
		super(message, options.cause === undefined ? undefined : { cause: options.cause });
		this.name = 'SubmissionRepositoryError';
		this.code = code;
		this.details = Object.freeze({ ...(options.details ?? {}) });
		this.stagedFileDisposition = options.stagedFileDisposition ?? 'delete';
	}
}

interface IdempotencyRow {
	conversation_id: string;
	created_at: Date;
	id: string;
	request_fingerprint: Buffer;
	retry_of_job_id: string | null;
	reservation_bytes: string;
	status: SubmissionJobStatus;
}

interface RetrySourceJobRow {
	conversation_id: string;
	id: string;
	mode: SubmissionMode;
	model: string;
	params: unknown;
	prompt: string | null;
	request_fingerprint: Buffer;
	requested_outputs: number;
	status: SubmissionJobStatus;
	token_id: string;
}

interface RetrySourceInputRow {
	delete_state: RetrySourceInputFile['deleteState'];
	expired: boolean;
	expires_at: Date | null;
	height: number;
	id: string;
	kind: RetrySourceInputFile['kind'];
	mime_type: string;
	original_name: string;
	position: number;
	sha256: Buffer;
	size_bytes: string;
	storage_key: string | null;
	width: number;
}

interface RetrySourceLeaseRow {
	expires_at: Date;
}

interface RetryLeaseInputStateRow {
	cleanup_lease_id: string | null;
	delete_state: RetrySourceInputFile['deleteState'];
	id: string;
	storage_key: string | null;
}

interface RetryLeaseSourceStateRow {
	hidden_at: Date | null;
	status: SubmissionJobStatus;
}

interface StorageAccountRow {
	reserved_bytes: string;
	result_bytes: string;
	temporary_bytes: string;
}

interface QuotaRow {
	mode: 'fixed' | 'inherit' | 'unlimited';
	quota_bytes: string | null;
}

interface SettingRow {
	key: string;
	value: unknown;
}

interface ModelRow {
	capabilities_match: boolean;
	enabled: boolean;
	reservation_bytes_per_output: string;
}

interface ActiveCountRow {
	processing_count: string;
	queued_count: string;
}

interface AdmissionInput {
	capabilitiesJson: string | null;
	model: string;
	requestedOutputs: number;
	temporaryBytes: bigint;
	userId: string;
}

interface AdmissionResult {
	reservationBytes: bigint;
}

interface IntegrationGateRow {
	availability: 'available' | 'unavailable' | 'unknown';
	availability_epoch: string;
	current_revision: string | null;
	generation_service_paused: boolean;
	lifecycle: 'paired' | 'unconfigured';
}

interface CreatedJobRow {
	conversation_id: string;
	created_at: Date;
	id: string;
	reservation_bytes: string;
	status: SubmissionJobStatus;
}

function repositoryError(
	code: SubmissionRepositoryErrorCode,
	message: string,
	options?: ConstructorParameters<typeof SubmissionRepositoryError>[2]
): SubmissionRepositoryError {
	return new SubmissionRepositoryError(code, message, options);
}

function policyChanged(message = 'Submission policy changed'): SubmissionRepositoryError {
	return repositoryError('POLICY_CHANGED', message);
}

function unavailable(cause?: unknown): SubmissionRepositoryError {
	return repositoryError('UNAVAILABLE', 'Submission repository is unavailable', { cause });
}

function commitOutcomeUnknown(commitError: unknown, ...resolutionErrors: unknown[]): SubmissionRepositoryError {
	const causes = [commitError, ...resolutionErrors];
	return repositoryError(
		'COMMIT_OUTCOME_UNKNOWN',
		'Submission commit outcome could not be resolved',
		{
			cause: causes.length === 1 ? causes[0] : new AggregateError(causes),
			stagedFileDisposition: 'retain'
		}
	);
}

function jsonValue(value: unknown, field: string): string {
	let serialized: string | undefined;
	try {
		serialized = JSON.stringify(value);
	} catch {
		throw policyChanged(`${field} is not serializable`);
	}
	if (serialized === undefined) throw policyChanged(`${field} is not serializable`);
	return serialized;
}

function safeInteger(value: unknown, field: string, minimum = 0): number {
	if (!Number.isSafeInteger(value) || (value as number) < minimum) {
		throw policyChanged(`${field} is outside the supported range`);
	}
	return value as number;
}

function safeDatabaseBigInt(value: string, field: string): bigint {
	if (!/^(?:0|[1-9]\d*)$/.test(value)) throw unavailable(new Error(`Invalid ${field}`));
	const parsed = BigInt(value);
	if (parsed > MAX_SAFE_BYTES) throw policyChanged(`${field} exceeds the supported range`);
	return parsed;
}

function safeDatabaseCount(value: string, field: string): number {
	const parsed = safeDatabaseBigInt(value, field);
	return Number(parsed);
}

function safeNumber(value: bigint, field: string): number {
	if (value < 0n || value > MAX_SAFE_BYTES) throw policyChanged(`${field} exceeds the supported range`);
	return Number(value);
}

function uuid(value: string, field: string): string {
	if (typeof value !== 'string' || !UUID_PATTERN.test(value)) throw policyChanged(`${field} is invalid`);
	return value;
}

function sourceCopyPurpose(value: unknown): SourceCopyPurpose {
	if (value === 'retry') return 'retry';
	if (value === 'regenerate') return 'regenerate';
	throw policyChanged('Source copy purpose is invalid');
}

function sourceStatusAllowed(status: SubmissionJobStatus, purpose: SourceCopyPurpose): boolean {
	return purpose === 'regenerate'
		? status === 'succeeded'
		: status === 'failed' || status === 'uncertain';
}

function requireSourceStatus(
	status: SubmissionJobStatus,
	purpose: SourceCopyPurpose
): asserts status is RetrySourceJob['status'] {
	if (!sourceStatusAllowed(status, purpose)) {
		throw repositoryError('RETRY_INVALID_STATE', 'Source job is not valid for this operation');
	}
}

function checkedNow(source: () => Date): Date {
	const value = source();
	if (!(value instanceof Date) || !Number.isFinite(value.getTime())) throw policyChanged('Clock is invalid');
	return new Date(value.getTime());
}

function retrySourceLeaseDuration(value: number): number {
	if (!Number.isSafeInteger(value) || value < 1_000 || value > MAX_RETRY_SOURCE_LEASE_MS) {
		throw policyChanged('Retry source lease duration is invalid');
	}
	return value;
}

function databaseDate(value: unknown, field: string): Date {
	if (!(value instanceof Date) || !Number.isFinite(value.getTime())) throw unavailable(new Error(`Invalid ${field}`));
	return value;
}

function jsonObject(value: unknown, field: string): Readonly<Record<string, unknown>> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) throw policyChanged(`${field} is invalid`);
	return value as Readonly<Record<string, unknown>>;
}

function validatedDigest(value: Uint8Array, field: string): Buffer {
	if (!(value instanceof Uint8Array) || value.byteLength !== 32) {
		throw policyChanged(`${field} must be a 32-byte digest`);
	}
	return Buffer.from(value);
}

function mapJob(row: IdempotencyRow | CreatedJobRow): SubmittedImageJob {
	return {
		conversationId: row.conversation_id,
		createdAt: row.created_at,
		id: row.id,
		reservationBytes: safeNumber(
			safeDatabaseBigInt(row.reservation_bytes, 'job reservation'),
			'job reservation'
		),
		status: row.status
	};
}

async function readIdempotency(
	database: Pool | PoolClient,
	userId: string,
	idempotencyKey: string,
	requestFingerprint: Buffer,
	retryOfJobId: string | null,
	conversationId: string | null
): Promise<IdempotencyLookupResult> {
	const result = await database.query<IdempotencyRow>(
			`SELECT id, conversation_id, status, created_at, reservation_bytes::text,
			        request_fingerprint, retry_of_job_id
		 FROM image_jobs
		 WHERE user_id = $1 AND idempotency_key = $2`,
		[userId, idempotencyKey]
	);
	const row = result.rows[0];
	if (!row) return { kind: 'missing' };
	if (conversationId !== null && row.conversation_id !== conversationId) return { kind: 'conflict' };
	if (row.retry_of_job_id !== retryOfJobId) return { kind: 'conflict' };
	if (!Buffer.from(row.request_fingerprint).equals(requestFingerprint)) return { kind: 'conflict' };
	return { job: mapJob(row), kind: 'match' };
}

async function readRetryIdempotency(
	database: Pool | PoolClient,
	userId: string,
	idempotencyKey: string,
	retryOfJobId: string,
	purpose: SourceCopyPurpose
): Promise<IdempotencyLookupResult> {
	const result = await database.query<IdempotencyRow>(
			`SELECT id, conversation_id, status, created_at, reservation_bytes::text,
		        request_fingerprint, retry_of_job_id
		 FROM image_jobs
		 WHERE user_id = $1 AND idempotency_key = $2`,
		[userId, idempotencyKey]
	);
	const row = result.rows[0];
	if (!row) return { kind: 'missing' };
	if (row.retry_of_job_id !== retryOfJobId) return { kind: 'conflict' };
	const sourceResult = await database.query<{ status: SubmissionJobStatus }>(
		`SELECT status
		 FROM image_jobs
		 WHERE id = $1 AND user_id = $2`,
		[retryOfJobId, userId]
	);
	const source = sourceResult.rows[0];
	if (!source) throw repositoryError('RETRY_NOT_FOUND', 'Source job was not found');
	requireSourceStatus(source.status, purpose);
	return { job: mapJob(row), kind: 'match' };
}

async function lockSubmissionUser(client: PoolClient, userId: string): Promise<void> {
	await client.query(
		`SELECT pg_advisory_xact_lock(
		   hashtextextended($2 || $1::uuid::text, 0)
		 )`,
		[userId, USER_JOB_LOCK_NAMESPACE]
	);
}

async function lockGlobalRetryCopyGate(client: PoolClient): Promise<void> {
	await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
		GLOBAL_RETRY_COPY_LOCK_NAMESPACE
	]);
}

async function lockSubmissionGate(client: PoolClient): Promise<IntegrationGateRow> {
	const result = await client.query<IntegrationGateRow>(
		`SELECT lifecycle, current_revision::text, availability,
		        availability_epoch::text, generation_service_paused
		 FROM integration_control
		 WHERE singleton = true
		 FOR SHARE`
	);
	const gate = result.rows[0];
	if (!gate) throw unavailable(new Error('Integration control row is missing'));
	if (!/^(?:0|[1-9]\d*)$/.test(gate.availability_epoch)) {
		throw unavailable(new Error('Integration availability epoch is invalid'));
	}
	if (
		gate.current_revision !== null &&
		(!/^[1-9]\d*$/.test(gate.current_revision) || BigInt(gate.current_revision) > MAX_SAFE_BYTES)
	) {
		throw unavailable(new Error('Integration revision is invalid'));
	}
	return gate;
}

function requireSubmissionGate(gate: IntegrationGateRow): void {
	if (
		gate.lifecycle !== 'paired' ||
		gate.current_revision === null ||
		gate.availability !== 'available'
	) {
		throw repositoryError('INTEGRATION_UNAVAILABLE', 'New API integration is unavailable');
	}
	if (gate.generation_service_paused) {
		throw repositoryError('SERVICE_PAUSED', 'Generation service is paused');
	}
}

async function readRetrySource(
	database: Pool | PoolClient,
	userId: string,
	jobId: string,
	lock: boolean,
	now: Date,
	purpose: SourceCopyPurpose
): Promise<RetrySourceJob> {
	const lockClause = lock ? ' FOR SHARE' : '';
	const jobResult = await database.query<RetrySourceJobRow>(
			`SELECT id, conversation_id, token_id::text, mode, status, prompt, model, params,
		        requested_outputs, request_fingerprint
		 FROM image_jobs
		 WHERE id = $1 AND user_id = $2 AND hidden_at IS NULL${lockClause}`,
		[jobId, userId]
	);
	const job = jobResult.rows[0];
	if (!job) throw repositoryError('RETRY_NOT_FOUND', 'Retry source job was not found');
	requireSourceStatus(job.status, purpose);
	if (job.prompt === null || job.params === null) {
		throw repositoryError('RETRY_INPUTS_UNAVAILABLE', 'Retry source content is unavailable');
	}
	const inputResult = await database.query<RetrySourceInputRow>(
		`SELECT id, kind, position, storage_key, original_name, mime_type,
		        size_bytes::text, width, height, sha256, expires_at, delete_state,
		        expires_at IS NULL OR expires_at <= $3 AS expired
		 FROM job_input_files
		 WHERE job_id = $1 AND user_id = $2
		 ORDER BY kind, position, id${lockClause}`,
		[jobId, userId, now]
	);
	if (
		inputResult.rows.some(
			(row) => row.delete_state !== 'active' || row.storage_key === null || row.expired
		)
	) {
		throw repositoryError('RETRY_INPUTS_UNAVAILABLE', 'Retry source inputs are unavailable');
	}
	if (
		(job.mode === 'generation' && inputResult.rows.length !== 0) ||
		(job.mode === 'edit' && !inputResult.rows.some((row) => row.kind === 'reference'))
	) {
		throw policyChanged('Retry source mode does not match its inputs');
	}
	const requestFingerprint = validatedDigest(job.request_fingerprint, 'Retry source request fingerprint');
	return {
		conversationId: job.conversation_id,
		id: job.id,
		inputFiles: inputResult.rows.map((row) => ({
			deleteState: row.delete_state,
			expiresAt: row.expires_at,
			height: safeInteger(row.height, 'Retry input height', 1),
			id: row.id,
			kind: row.kind,
			mimeType: row.mime_type,
			originalName: row.original_name,
			position: safeInteger(row.position, 'Retry input position', 0),
			sha256: validatedDigest(row.sha256, 'Retry input SHA-256'),
			sizeBytes: safeNumber(safeDatabaseBigInt(row.size_bytes, 'Retry input size'), 'Retry input size'),
			storageKey: row.storage_key!,
			width: safeInteger(row.width, 'Retry input width', 1)
		})),
		mode: job.mode,
		model: job.model,
		params: jsonObject(job.params, 'Retry source parameters'),
		prompt: job.prompt,
		requestFingerprint,
		requestedOutputs: safeInteger(job.requested_outputs, 'Retry requested outputs', 1),
		status: job.status,
		tokenId: safeNumber(safeDatabaseBigInt(job.token_id, 'Retry token ID'), 'Retry token ID')
	};
}

function settingInteger(
	settings: ReadonlyMap<string, unknown>,
	key: string,
	minimum: number
): number {
	if (!settings.has(key)) throw policyChanged(`Required setting ${key} is missing`);
	return safeInteger(settings.get(key), key, minimum);
}

async function evaluateAdmission(
	client: PoolClient,
	input: AdmissionInput,
	gate: IntegrationGateRow
): Promise<AdmissionResult> {
	requireSubmissionGate(gate);
	const profile = await client.query(
		`SELECT id
		 FROM user_profiles
		 WHERE id = $1 AND status = 1
		 FOR SHARE`,
		[input.userId]
	);
	if (profile.rowCount !== 1) {
		throw repositoryError('USER_DISABLED', 'Submission user is unavailable');
	}

	await client.query(
		`INSERT INTO storage_accounts (user_id)
		 VALUES ($1)
		 ON CONFLICT (user_id) DO NOTHING`,
		[input.userId]
	);
	const accountResult = await client.query<StorageAccountRow>(
		`SELECT result_bytes::text, temporary_bytes::text, reserved_bytes::text
		 FROM storage_accounts
		 WHERE user_id = $1
		 FOR UPDATE`,
		[input.userId]
	);
	const account = accountResult.rows[0];
	if (!account) throw unavailable();

	const quotaResult = await client.query<QuotaRow>(
		`SELECT mode, quota_bytes::text
		 FROM user_storage_quotas
		 WHERE user_id = $1
		 FOR SHARE`,
		[input.userId]
	);
	const settingsResult = await client.query<SettingRow>(
		`SELECT key, value
		 FROM app_settings
		 WHERE key = ANY($1::text[])
		 ORDER BY key
		 FOR SHARE`,
		[[
			'default_quota_bytes',
			'max_outputs_per_job',
			'per_user_queued_limit',
			'per_user_running_limit'
		]]
	);
	const settings = new Map(settingsResult.rows.map((row) => [row.key, row.value]));
	if (settings.size !== 4) throw policyChanged('Submission settings are incomplete');
	const queuedLimit = settingInteger(settings, 'per_user_queued_limit', 0);
	settingInteger(settings, 'per_user_running_limit', 0);
	const maximumOutputs = settingInteger(settings, 'max_outputs_per_job', 1);
	if (input.requestedOutputs > maximumOutputs) {
		throw repositoryError('OUTPUT_LIMIT_EXCEEDED', 'Requested outputs exceed the current limit', {
			details: { limit: maximumOutputs }
		});
	}

	const modelResult = await client.query<ModelRow>(
		`SELECT enabled,
		        CASE WHEN $2::jsonb IS NULL THEN true ELSE capabilities = $2::jsonb END AS capabilities_match,
		        reservation_bytes_per_output::text
		 FROM model_capabilities
		 WHERE model_id = $1
		 FOR SHARE`,
		[input.model, input.capabilitiesJson]
	);
	const model = modelResult.rows[0];
	if (!model || !model.enabled || !model.capabilities_match) {
		throw policyChanged('Model policy changed during submission');
	}
	const reservationPerOutput = safeDatabaseBigInt(
		model.reservation_bytes_per_output,
		'model reservation'
	);
	const reservationBytes = reservationPerOutput * BigInt(input.requestedOutputs);
	if (reservationBytes > MAX_SAFE_BYTES) {
		throw policyChanged('Job reservation exceeds the supported range');
	}

	const activeResult = await client.query<ActiveCountRow>(
		`SELECT count(*) FILTER (WHERE status = 'queued')::text AS queued_count,
		        count(*) FILTER (WHERE status = 'processing')::text AS processing_count
		 FROM image_jobs
		 WHERE user_id = $1 AND status IN ('queued', 'processing')`,
		[input.userId]
	);
	const active = activeResult.rows[0];
	if (!active) throw unavailable();
	const queuedCount = safeDatabaseCount(active.queued_count, 'queued job count');
	// Running capacity is enforced by the worker claim transaction.
	safeDatabaseCount(active.processing_count, 'processing job count');
	if (queuedCount >= queuedLimit) {
		throw repositoryError('QUEUE_LIMIT_REACHED', 'Queued job limit reached', {
			details: { limit: queuedLimit, scope: 'queued' }
		});
	}

	const resultBytes = safeDatabaseBigInt(account.result_bytes, 'result bytes');
	const temporaryBytes = safeDatabaseBigInt(account.temporary_bytes, 'temporary bytes');
	const reservedBytes = safeDatabaseBigInt(account.reserved_bytes, 'reserved bytes');
	const currentBytes = resultBytes + temporaryBytes + reservedBytes;
	const requiredBytes = input.temporaryBytes + reservationBytes;
	if (currentBytes + requiredBytes > MAX_SAFE_BYTES) {
		throw policyChanged('Storage account exceeds the supported range');
	}

	const quota = quotaResult.rows[0];
	if (quota?.mode !== 'unlimited') {
		const effectiveQuota =
			quota?.mode === 'fixed'
				? quota.quota_bytes === null
					? (() => {
							throw policyChanged('Fixed quota is missing');
						})()
					: safeDatabaseBigInt(quota.quota_bytes, 'fixed quota')
				: BigInt(settingInteger(settings, 'default_quota_bytes', 0));
		if (currentBytes >= effectiveQuota || currentBytes + requiredBytes > effectiveQuota) {
			throw repositoryError('QUOTA_EXCEEDED', 'Storage quota exceeded', {
				details: {
					quota_bytes: safeNumber(effectiveQuota, 'effective quota'),
					required_bytes: safeNumber(requiredBytes, 'required bytes'),
					reserved_bytes: safeNumber(reservedBytes, 'reserved bytes'),
					temporary_bytes: safeNumber(temporaryBytes, 'temporary bytes'),
					used_bytes: safeNumber(resultBytes, 'result bytes')
				}
			});
		}
	}
	return { reservationBytes };
}

function checkedInput(input: SubmitImageJobInput): {
	capabilitiesJson: string;
	fingerprint: Buffer;
	paramsJson: string;
	retrySourceFingerprint: Buffer | null;
	retrySourceLeaseId: string | null;
	sourceCopyPurpose: SourceCopyPurpose | null;
	temporaryBytes: bigint;
} {
	if (!input || typeof input !== 'object') throw policyChanged('Submission input is invalid');
	if (input.conversationId !== null) uuid(input.conversationId, 'conversation ID');
	if (input.mode !== 'generation' && input.mode !== 'edit') throw policyChanged('Submission mode is invalid');
	if (typeof input.prompt !== 'string' && input.prompt !== null) throw policyChanged('Prompt is invalid');
	if (typeof input.model !== 'string' || input.model.length < 1 || input.model.length > 255) {
		throw policyChanged('Model is invalid');
	}
	safeInteger(input.tokenId, 'token ID', 1);
	safeInteger(input.requestedOutputs, 'requested outputs', 1);
	if (!Array.isArray(input.inputFiles) || input.inputFiles.length > 11) {
		throw policyChanged('Input file collection is invalid');
	}
	let retrySourceFingerprint: Buffer | null = null;
	let retrySourceLeaseId: string | null = null;
	let copyPurpose: SourceCopyPurpose | null = null;
	if (input.retryOfJobId === null) {
		if (
			(input.sourceCopyPurpose !== undefined && input.sourceCopyPurpose !== null) ||
			(input.retrySourceFingerprint !== undefined && input.retrySourceFingerprint !== null) ||
			(input.retrySourceLeaseId !== undefined && input.retrySourceLeaseId !== null)
		) {
			throw policyChanged('Retry source proof is unexpected');
		}
	} else {
		uuid(input.retryOfJobId, 'retry source job ID');
		copyPurpose = sourceCopyPurpose(input.sourceCopyPurpose);
		if (!input.retrySourceFingerprint) throw policyChanged('Retry source fingerprint is missing');
		if (!input.retrySourceLeaseId) throw policyChanged('Retry source lease ID is missing');
		retrySourceFingerprint = validatedDigest(
			input.retrySourceFingerprint,
			'Retry source fingerprint'
		);
		retrySourceLeaseId = uuid(input.retrySourceLeaseId, 'retry source lease ID');
	}

	let temporaryBytes = 0n;
	for (const [index, file] of input.inputFiles.entries()) {
		if (!file || typeof file !== 'object') throw policyChanged(`Input file ${index} is invalid`);
		temporaryBytes += BigInt(safeInteger(file.sizeBytes, `input file ${index} size`, 1));
		safeInteger(file.width, `input file ${index} width`, 1);
		safeInteger(file.height, `input file ${index} height`, 1);
		safeInteger(file.position, `input file ${index} position`, 0);
		validatedDigest(file.sha256, `input file ${index} SHA-256`);
	}
	if (temporaryBytes > MAX_SAFE_BYTES) throw policyChanged('Input bytes exceed the supported range');

	return {
		capabilitiesJson: jsonValue(input.expectedModelCapabilities, 'Expected model capabilities'),
		fingerprint: validatedDigest(input.requestFingerprint, 'Request fingerprint'),
		paramsJson: jsonValue(input.params, 'Submission parameters'),
		retrySourceFingerprint,
		retrySourceLeaseId,
		sourceCopyPurpose: copyPurpose,
		temporaryBytes
	};
}

function normalizeRepositoryError(error: unknown): SubmissionRepositoryError {
	return error instanceof SubmissionRepositoryError ? error : unavailable(error);
}

export class SubmissionRepository {
	constructor(
		private readonly pool: Pool,
		private readonly now: () => Date = () => new Date()
	) {}

	/**
	 * Read-only idempotency fast path. The authoritative submit transaction always
	 * repeats this lookup after taking the per-user advisory lock.
	 */
	async findIdempotent(
		userId: string,
		idempotencyKey: string,
		requestFingerprint: Uint8Array,
		conversationIdValue?: string | null
	): Promise<IdempotencyLookupResult> {
		const conversationId =
			conversationIdValue === undefined || conversationIdValue === null
				? null
				: uuid(conversationIdValue, 'conversation ID');
		try {
			return await readIdempotency(
				this.pool,
				userId,
				idempotencyKey,
				validatedDigest(requestFingerprint, 'Request fingerprint'),
				null,
				conversationId
			);
		} catch (error) {
			throw normalizeRepositoryError(error);
		}
	}

	async findRetryIdempotent(
		userIdValue: string,
		idempotencyKey: string,
		retryOfJobIdValue: string,
		purposeValue: SourceCopyPurpose
	): Promise<IdempotencyLookupResult> {
		const userId = uuid(userIdValue, 'user ID');
		const retryOfJobId = uuid(retryOfJobIdValue, 'retry source job ID');
		const purpose = sourceCopyPurpose(purposeValue);
		try {
			return await readRetryIdempotency(this.pool, userId, idempotencyKey, retryOfJobId, purpose);
		} catch (error) {
			throw normalizeRepositoryError(error);
		}
	}

	async getRetrySource(
		userIdValue: string,
		jobIdValue: string,
		purposeValue: SourceCopyPurpose
	): Promise<RetrySourceJob> {
		const userId = uuid(userIdValue, 'user ID');
		const jobId = uuid(jobIdValue, 'retry source job ID');
		const purpose = sourceCopyPurpose(purposeValue);
		try {
			return await readRetrySource(this.pool, userId, jobId, false, checkedNow(this.now), purpose);
		} catch (error) {
			throw normalizeRepositoryError(error);
		}
	}

	async acquireRetrySourceLease(input: AcquireRetrySourceLeaseInput): Promise<RetrySourcePreflightResult> {
		const userId = uuid(input.userId, 'user ID');
		const sourceJobId = uuid(input.sourceJobId, 'retry source job ID');
		const leaseId = uuid(input.leaseId, 'retry source lease ID');
		const idempotencyKey = uuid(input.idempotencyKey, 'idempotency key');
		const duration = retrySourceLeaseDuration(input.leaseDurationMs);
		const purpose = sourceCopyPurpose(input.sourceCopyPurpose);
		try {
			return await withTransaction(this.pool, async (client) => {
				const integrationGate = await lockSubmissionGate(client);
				await lockSubmissionUser(client, userId);
				const existing = await readRetryIdempotency(
					client,
					userId,
					idempotencyKey,
					sourceJobId,
					purpose
				);
				if (existing.kind === 'match') return { job: existing.job, kind: 'replay' };
				if (existing.kind === 'conflict') {
					throw repositoryError('IDEMPOTENCY_CONFLICT', 'Idempotency key belongs to another request');
				}
				let source = await readRetrySource(
					client,
					userId,
					sourceJobId,
					true,
					checkedNow(this.now),
					purpose
				);
				const temporaryBytes = source.inputFiles.reduce(
					(total, file) => total + BigInt(file.sizeBytes),
					0n
				);
				await evaluateAdmission(client, {
					capabilitiesJson: null,
					model: source.model,
					requestedOutputs: source.requestedOutputs,
					temporaryBytes,
					userId
				}, integrationGate);
				await lockGlobalRetryCopyGate(client);
				const pruneNow = checkedNow(this.now);
				// Deleting every expired row fences a concurrent renewal at the row lock:
				// PostgreSQL rechecks the expiry predicate after that renewal commits.
				await client.query('DELETE FROM job_input_read_leases WHERE expires_at <= $1', [pruneNow]);
				const recheckNow = checkedNow(this.now);
				if (recheckNow > pruneNow) {
					await client.query('DELETE FROM job_input_read_leases WHERE expires_at <= $1', [
						recheckNow
					]);
				}
				const now = checkedNow(this.now);
				// Revalidate after every potentially blocking lock and grant a full lease
				// from this point, not from the pre-lock request timestamp.
				source = await readRetrySource(client, userId, sourceJobId, true, now, purpose);
				const expiresAt = new Date(now.getTime() + duration);
				const activeLease = await client.query(
					'SELECT 1 FROM job_input_read_leases WHERE user_id = $1',
					[userId]
				);
				if (activeLease.rowCount !== 0) {
					throw repositoryError('RETRY_COPY_BUSY', 'Another retry copy is already active', {
						details: { limit: 1, scope: 'user' }
					});
				}
				const globalActive = await client.query<{ count: string }>(
					'SELECT count(*)::text AS count FROM job_input_read_leases'
				);
				if (
					safeDatabaseCount(globalActive.rows[0]?.count ?? '', 'active retry copy count') >=
					GLOBAL_RETRY_COPY_LIMIT
				) {
					throw repositoryError('RETRY_COPY_BUSY', 'Global retry copy capacity is full', {
						details: { limit: GLOBAL_RETRY_COPY_LIMIT, scope: 'global' }
					});
				}
				const leaseResult = await client.query<RetrySourceLeaseRow>(
					`INSERT INTO job_input_read_leases
					 (lease_id, source_job_id, user_id, expires_at, created_at)
					 VALUES ($1, $2, $3, $4, $5)
					 RETURNING expires_at`,
					[leaseId, sourceJobId, userId, expiresAt, now]
				);
				const barrier = await client.query(
					`UPDATE job_input_files
					 SET retry_read_lease_expires_at = GREATEST(
					       COALESCE(retry_read_lease_expires_at, '-infinity'::timestamptz),
					       $3::timestamptz
					     )
					 WHERE job_id = $1 AND user_id = $2
					   AND delete_state = 'active' AND storage_key IS NOT NULL`,
					[sourceJobId, userId, expiresAt]
				);
				if (barrier.rowCount !== source.inputFiles.length) {
					throw repositoryError('RETRY_INPUTS_UNAVAILABLE', 'Retry source inputs changed while leasing');
				}
				return {
					kind: 'lease',
					lease: {
						expiresAt: databaseDate(leaseResult.rows[0]?.expires_at, 'retry source lease expiry'),
						leaseId,
						source
					}
				};
			});
		} catch (error) {
			throw normalizeRepositoryError(error);
		}
	}

	async renewRetrySourceLease(input: RetrySourceLeaseInput): Promise<boolean> {
		const userId = uuid(input.userId, 'user ID');
		const sourceJobId = uuid(input.sourceJobId, 'retry source job ID');
		const leaseId = uuid(input.leaseId, 'retry source lease ID');
		const duration = retrySourceLeaseDuration(input.leaseDurationMs);
		const purpose = sourceCopyPurpose(input.sourceCopyPurpose);
		try {
			return await withTransaction(this.pool, async (client) => {
				await lockSubmissionUser(client, userId);
				const source = await client.query<RetryLeaseSourceStateRow>(
					`SELECT status, hidden_at
					 FROM image_jobs
					 WHERE id = $1 AND user_id = $2
					 FOR SHARE`,
					[sourceJobId, userId]
				);
				const sourceRow = source.rows[0];
				if (
					!sourceRow ||
					sourceRow.hidden_at !== null ||
					!sourceStatusAllowed(sourceRow.status, purpose)
				) {
					return false;
				}
				const inputs = await client.query<RetryLeaseInputStateRow>(
					`SELECT id, storage_key, delete_state, cleanup_lease_id
					 FROM job_input_files
					 WHERE job_id = $1 AND user_id = $2
					 ORDER BY id
					 FOR UPDATE`,
					[sourceJobId, userId]
				);
				const lease = await client.query<RetrySourceLeaseRow>(
					`SELECT expires_at
					 FROM job_input_read_leases
					 WHERE lease_id = $1 AND source_job_id = $2 AND user_id = $3
					 FOR UPDATE`,
					[leaseId, sourceJobId, userId]
				);
				const now = checkedNow(this.now);
				const expiresAt = new Date(now.getTime() + duration);
				const current = lease.rows[0];
				if (!current || databaseDate(current.expires_at, 'retry source lease expiry') <= now) {
					return false;
				}
				if (
					inputs.rows.some(
						(row) =>
							row.delete_state !== 'active' ||
							row.storage_key === null ||
							row.cleanup_lease_id !== null
					)
				) {
					return false;
				}
				const renewed = await client.query(
					`UPDATE job_input_read_leases
					 SET expires_at = $4
					 WHERE lease_id = $1 AND source_job_id = $2 AND user_id = $3`,
					[leaseId, sourceJobId, userId, expiresAt]
				);
				if (renewed.rowCount !== 1) return false;
				await client.query(
					`UPDATE job_input_files
					 SET retry_read_lease_expires_at = GREATEST(
					       COALESCE(retry_read_lease_expires_at, '-infinity'::timestamptz),
					       $3::timestamptz
					     )
					 WHERE job_id = $1 AND user_id = $2`,
					[sourceJobId, userId, expiresAt]
				);
				return true;
			});
		} catch (error) {
			throw normalizeRepositoryError(error);
		}
	}

	async releaseRetrySourceLease(input: Omit<RetrySourceLeaseInput, 'leaseDurationMs'>): Promise<boolean> {
		const userId = uuid(input.userId, 'user ID');
		const sourceJobId = uuid(input.sourceJobId, 'retry source job ID');
		const leaseId = uuid(input.leaseId, 'retry source lease ID');
		try {
			return await withTransaction(this.pool, async (client) => {
				await lockSubmissionUser(client, userId);
				await client.query(
					`SELECT id
					 FROM job_input_files
					 WHERE job_id = $1 AND user_id = $2
					 ORDER BY id
					 FOR UPDATE`,
					[sourceJobId, userId]
				);
				const now = checkedNow(this.now);
				const released = await client.query(
					`DELETE FROM job_input_read_leases
					 WHERE lease_id = $1 AND source_job_id = $2 AND user_id = $3`,
					[leaseId, sourceJobId, userId]
				);
				if (released.rowCount !== 1) return false;
				await client.query(
					`UPDATE job_input_files
					 SET retry_read_lease_expires_at = (
					   SELECT max(expires_at)
					   FROM job_input_read_leases
					   WHERE source_job_id = $1 AND user_id = $2 AND expires_at > $3
					 )
					 WHERE job_id = $1 AND user_id = $2`,
					[sourceJobId, userId, now]
				);
				return true;
			});
		} catch (error) {
			throw normalizeRepositoryError(error);
		}
	}

	async submit(input: SubmitImageJobInput): Promise<SubmissionResult> {
		const prepared = checkedInput(input);
		const client = await this.connect();
		let transactionOpen = false;
		let released = false;

		const release = (destroy = false): void => {
			if (released) return;
			released = true;
			client.release(destroy);
		};

		try {
			await client.query('BEGIN');
			transactionOpen = true;
			const intended = await this.submitLocked(client, input, prepared);

			try {
				await client.query('COMMIT');
				transactionOpen = false;
				release();
				return intended;
			} catch (commitError) {
				// A lost COMMIT response does not prove rollback. Never issue cleanup
				// based on that connection; resolve from a fresh pool checkout instead.
				transactionOpen = false;
				release(true);
				return await this.resolveUnknownCommit(input, prepared.fingerprint, intended, commitError);
			}
		} catch (error) {
			let rollbackFailed = false;
			let destroyClient = !transactionOpen;
			if (transactionOpen) {
				try {
					await client.query('ROLLBACK');
				} catch {
					rollbackFailed = true;
				}
			}
			if (rollbackFailed) destroyClient = true;
			release(destroyClient);
			throw normalizeRepositoryError(error);
		}
	}

	private async connect(): Promise<PoolClient> {
		try {
			return await this.pool.connect();
		} catch (error) {
			throw unavailable(error);
		}
	}

	private async submitLocked(
		client: PoolClient,
		input: SubmitImageJobInput,
		prepared: ReturnType<typeof checkedInput>
	): Promise<SubmissionResult> {
		const integrationGate = await lockSubmissionGate(client);
		await lockSubmissionUser(client, input.userId);

		const profile = await client.query(
			`SELECT id
			 FROM user_profiles
			 WHERE id = $1 AND status = 1
			 FOR SHARE`,
			[input.userId]
		);
		if (profile.rowCount !== 1) {
			throw repositoryError('USER_DISABLED', 'Submission user is unavailable');
		}

		const existing = await readIdempotency(
			client,
			input.userId,
			input.idempotencyKey,
			prepared.fingerprint,
			input.retryOfJobId,
			input.conversationId
		);
		if (existing.kind === 'match') return { job: existing.job, kind: 'replay' };
		if (existing.kind === 'conflict') {
			throw repositoryError('IDEMPOTENCY_CONFLICT', 'Idempotency key belongs to another request');
		}
		if (input.retryOfJobId !== null) {
			const sourceResult = await client.query<{
				conversation_id: string;
				hidden_at: Date | null;
				params: unknown;
				prompt: string | null;
				request_fingerprint: Buffer;
				status: SubmissionJobStatus;
			}>(
					`SELECT conversation_id, status, hidden_at, prompt, params, request_fingerprint
				 FROM image_jobs
				 WHERE id = $1 AND user_id = $2
				 FOR SHARE`,
				[input.retryOfJobId, input.userId]
			);
			const source = sourceResult.rows[0];
			if (!source || source.hidden_at !== null) {
				throw repositoryError('RETRY_NOT_FOUND', 'Retry source job was not found');
			}
			if (input.conversationId === null || source.conversation_id !== input.conversationId) {
				throw policyChanged('Retry source conversation changed during submission');
			}
			if (prepared.sourceCopyPurpose === null) {
				throw policyChanged('Source copy purpose is missing');
			}
			requireSourceStatus(source.status, prepared.sourceCopyPurpose);
			if (source.prompt === null || source.params === null || prepared.retrySourceFingerprint === null) {
				throw repositoryError('RETRY_INPUTS_UNAVAILABLE', 'Retry source content is unavailable');
			}
			if (!Buffer.from(source.request_fingerprint).equals(prepared.retrySourceFingerprint)) {
				throw policyChanged('Retry source changed during submission');
			}
			const lease = await client.query(
				`SELECT 1
				 FROM job_input_read_leases
				 WHERE lease_id = $1 AND source_job_id = $2 AND user_id = $3
				   AND expires_at > clock_timestamp()
				 FOR SHARE`,
				[prepared.retrySourceLeaseId, input.retryOfJobId, input.userId]
			);
			if (lease.rowCount !== 1) {
				throw repositoryError('RETRY_INPUTS_UNAVAILABLE', 'Retry source lease is unavailable');
			}
		}

		const { reservationBytes } = await evaluateAdmission(client, {
			capabilitiesJson: prepared.capabilitiesJson,
			model: input.model,
			requestedOutputs: input.requestedOutputs,
			temporaryBytes: prepared.temporaryBytes,
			userId: input.userId
		}, integrationGate);

		const insertResult = await client.query<CreatedJobRow>(
				`INSERT INTO image_jobs
				 (id, conversation_id, user_id, token_id, mode, status, prompt, model, params,
				  requested_outputs, reservation_bytes, idempotency_key,
				  request_fingerprint, retry_of_job_id)
				 VALUES ($1, $2, $3, $4, $5, 'queued', $6, $7, $8::jsonb,
				         $9, $10, $11, $12, $13)
				 ON CONFLICT (user_id, idempotency_key) DO NOTHING
				 RETURNING id, conversation_id, status, created_at, reservation_bytes::text`,
			[
				input.jobId,
				input.conversationId ?? input.jobId,
				input.userId,
				input.tokenId,
				input.mode,
				input.prompt,
				input.model,
				prepared.paramsJson,
				input.requestedOutputs,
				reservationBytes.toString(),
				input.idempotencyKey,
				prepared.fingerprint,
				input.retryOfJobId
			]
		);
		const inserted = insertResult.rows[0];
		if (!inserted) {
			const raced = await readIdempotency(
				client,
				input.userId,
				input.idempotencyKey,
				prepared.fingerprint,
				input.retryOfJobId,
				input.conversationId
			);
			if (raced.kind === 'match') return { job: raced.job, kind: 'replay' };
			if (raced.kind === 'conflict') {
				throw repositoryError('IDEMPOTENCY_CONFLICT', 'Idempotency key belongs to another request');
			}
			throw unavailable();
		}

		for (const file of input.inputFiles) {
			await client.query(
				`INSERT INTO job_input_files
				 (id, job_id, user_id, kind, position, storage_key, original_name,
				  mime_type, size_bytes, width, height, sha256)
				 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
				[
					file.id,
					input.jobId,
					input.userId,
					file.kind,
					file.position,
					file.storageKey,
					file.originalName,
					file.mimeType,
					file.sizeBytes,
					file.width,
					file.height,
					validatedDigest(file.sha256, 'Input file SHA-256')
				]
			);
		}

		const accountUpdate = await client.query(
			`UPDATE storage_accounts
			 SET temporary_bytes = temporary_bytes + $2::bigint,
			     reserved_bytes = reserved_bytes + $3::bigint,
			     over_quota = false
			 WHERE user_id = $1`,
			[input.userId, prepared.temporaryBytes.toString(), reservationBytes.toString()]
		);
		if (accountUpdate.rowCount !== 1) throw unavailable();

		return { job: mapJob(inserted), kind: 'created' };
	}

	private async resolveUnknownCommit(
		input: SubmitImageJobInput,
		fingerprint: Buffer,
		intended: SubmissionResult,
		commitError: unknown
	): Promise<SubmissionResult> {
		let client: PoolClient;
		try {
			client = await this.pool.connect();
		} catch (connectionError) {
			throw commitOutcomeUnknown(commitError, connectionError);
		}

		let transactionOpen = false;
		let released = false;
		const release = (destroy = false): void => {
			if (released) return;
			released = true;
			client.release(destroy);
		};
		let resolved: IdempotencyLookupResult;
		try {
			await client.query('BEGIN');
			transactionOpen = true;
			// The original submission holds this transaction-scoped lock until its
			// commit or rollback has become globally visible. The following SELECT is
			// a separate READ COMMITTED statement and therefore sees that final state.
			await lockSubmissionUser(client, input.userId);
			resolved = await readIdempotency(
				client,
					input.userId,
					input.idempotencyKey,
					fingerprint,
					input.retryOfJobId,
					input.conversationId
			);
			await client.query('COMMIT');
			transactionOpen = false;
			release();
		} catch (resolutionError) {
			let rollbackError: unknown;
			if (transactionOpen) {
				try {
					await client.query('ROLLBACK');
					transactionOpen = false;
				} catch (error) {
					rollbackError = error;
				}
			}
			release(transactionOpen || rollbackError !== undefined);
			throw rollbackError === undefined
				? commitOutcomeUnknown(commitError, resolutionError)
				: commitOutcomeUnknown(commitError, resolutionError, rollbackError);
		}

		if (resolved.kind === 'conflict') {
			throw repositoryError('IDEMPOTENCY_CONFLICT', 'Idempotency key belongs to another request', {
				cause: commitError
			});
		}
		if (resolved.kind === 'missing') throw commitOutcomeUnknown(commitError);
		return {
			job: resolved.job,
			kind: intended.kind === 'created' && resolved.job.id === input.jobId ? 'created' : 'replay'
		};
	}
}
