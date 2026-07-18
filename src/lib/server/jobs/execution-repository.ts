import type { Pool, PoolClient } from 'pg';

export const MAX_EXECUTION_ATTEMPTS = 3;
export const MAX_RETENTION_DAYS = 36_500;
export const DEFAULT_EXECUTION_LEASE_MS = 120_000;
export const DEFAULT_BILLING_LEASE_MS = 60_000;

const MAX_LEASE_MS = 30 * 60 * 1_000;
const MAX_SCAN_LIMIT = 1_000;
const MAX_OUTPUT_BYTES = 100 * 1024 * 1024;
const MAX_OUTPUT_PIXELS = 25_000_000;
const MAX_DB_BIGINT = 9_223_372_036_854_775_807n;
const MAX_AUDIT_ATTEMPT_NUMBER = 32_767;
const USER_JOB_LOCK_NAMESPACE = 'image-job-user:';
const GLOBAL_CLAIM_LOCK_NAMESPACE = 'image-job-global-claim';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const REQUEST_ID_PATTERN =
	/^img_[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ERROR_CODE_PATTERN = /^[A-Z0-9_]{1,128}$/;
const STORAGE_KEY_PATTERN =
	/^users\/([0-9a-f-]{36})\/([0-9a-f-]{36})\/([0-9a-f-]{36})\.(png|jpe?g|webp)$/;

export type ExecutionJobStatus =
	| 'cancelled'
	| 'failed'
	| 'processing'
	| 'queued'
	| 'succeeded'
	| 'uncertain';
export type TerminalExecutionJobStatus = Exclude<ExecutionJobStatus, 'processing' | 'queued'>;
export type TerminalAttemptStatus = 'failed' | 'succeeded' | 'uncertain';

export type ExecutionRepositoryErrorCode =
	| 'COMMIT_OUTCOME_UNKNOWN'
	| 'INVALID_INPUT'
	| 'INVARIANT_VIOLATION'
	| 'UNAVAILABLE';

export class ExecutionRepositoryError extends Error {
	readonly code: ExecutionRepositoryErrorCode;

	constructor(code: ExecutionRepositoryErrorCode, message: string, cause?: unknown) {
		super(message, cause === undefined ? undefined : { cause });
		this.name = 'ExecutionRepositoryError';
		this.code = code;
	}
}

export interface ExecutionInputFile {
	height: number;
	id: string;
	kind: 'mask' | 'reference';
	mimeType: string;
	position: number;
	sha256: Buffer;
	sizeBytes: number;
	storageKey: string;
	width: number;
}

export interface ClaimedExecutionJob {
	attemptCount: number;
	availabilityEpoch: number;
	id: string;
	inputs: ExecutionInputFile[];
	integrationRevision: number;
	leaseExpiresAt: Date;
	leaseId: string;
	mode: 'edit' | 'generation';
	model: string;
	newApiUserId: number;
	newApiInternalUrl: string;
	params: Readonly<Record<string, unknown>>;
	prompt: string | null;
	requestedOutputs: number;
	reservationBytes: number;
	status: 'processing';
	tokenId: number;
	userId: string;
}

export type ClaimExecutionResult =
	| Readonly<{ job: ClaimedExecutionJob; kind: 'claimed'; leaseId: string }>
	| Readonly<{
			kind: 'global_limit' | 'integration_unavailable' | 'missing' | 'paused' | 'user_limit';
	  }>
	| Readonly<{ kind: 'not_queued'; status: ExecutionJobStatus }>;

export interface ClaimExecutionInput {
	jobId: string;
	leaseDurationMs?: number;
	leaseId: string;
}

export interface StartAttemptInput {
	attemptId: string;
	availabilityEpoch: number;
	integrationRevision: number;
	jobId: string;
	leaseId: string;
	requestId: string;
}

export type StartAttemptResult =
	| Readonly<{ attemptNumber: number; id: string; kind: 'started'; requestId: string }>
	| Readonly<{ kind: 'attempt_limit' | 'integration_unavailable' | 'paused' | 'stale' }>;

export type MarkDispatchedResult = Readonly<{
	kind: 'dispatched' | 'integration_unavailable' | 'paused' | 'stale';
}>;

export interface RetryNotForwardedInput {
	attemptId: string;
	errorCode: string;
	httpStatus: number | null;
	jobId: string;
	leaseDurationMs?: number;
	leaseId: string;
	nextAttempt: Readonly<{ attemptId: string; requestId: string }>;
}

export type RetryNotForwardedResult =
	| Readonly<{ attempt: { id: string; number: number; requestId: string }; kind: 'retried' }>
	| Readonly<{ kind: 'cancelled' }>
	| Readonly<{ kind: 'exhausted' }>
	| Readonly<{ kind: 'integration_unavailable' | 'paused' }>
	| Readonly<{ kind: 'stale' }>;

export interface SettleNotForwardedInput {
	attemptId: string;
	errorCode: string;
	httpStatus: number | null;
	jobId: string;
	leaseId: string;
}

export interface GeneratedImageSettlement {
	height: number;
	id: string;
	mimeType: 'image/jpeg' | 'image/png' | 'image/webp';
	position: number;
	sha256: Uint8Array;
	sizeBytes: number;
	storageKey: string;
	width: number;
}

export interface SettlementAttempt {
	errorCode: string | null;
	httpStatus: number | null;
	id: string;
	status: TerminalAttemptStatus;
}

export interface SettleExecutionInput {
	attempt: SettlementAttempt | null;
	errorCode: string | null;
	errorMessage: string | null;
	images: readonly GeneratedImageSettlement[];
	jobId: string;
	leaseId: string;
	status: TerminalExecutionJobStatus;
}

export type SettlementResult =
	| Readonly<{ kind: 'already_terminal'; status: TerminalExecutionJobStatus }>
	| Readonly<{ kind: 'cancel_requested' }>
	| Readonly<{ kind: 'deferred'; reason: 'integration_unavailable' | 'paused' }>
	| Readonly<{ kind: 'stale' }>
	| Readonly<{ kind: 'settled'; status: TerminalExecutionJobStatus }>;

export interface RecoverExpiredInput {
	after?: RecoverExpiredCursor;
	limit?: number;
}

export interface RecoverExpiredCursor {
	id: string;
	leaseExpiresAt: string;
}

export interface RecoveryResult {
	examined: number;
	failed: number;
	nextCursor: RecoverExpiredCursor | null;
	recovered: number;
	skipped: number;
}

export interface BillingClaim {
	id: string;
	jobId: string;
	lookupAttempts: number;
	model: string;
	newApiUserId: number;
	requestId: string;
	tokenId: number;
}

export interface ClaimBillingInput {
	leaseDurationMs?: number;
	leaseId: string;
	limit?: number;
}

export type CompleteBillingInput =
	| Readonly<{
		consumeQuota: number;
		leaseId: string;
		model: string | null;
		recordId: string;
		refundQuota: number;
		status: 'found';
	}>
	| Readonly<{
		leaseId: string;
		nextLookupDelayMs?: number;
		recordId: string;
		status: 'not_found';
	}>;

export interface ExecutionRepositoryOptions {
	now?: () => Date;
}

interface JobIdentityRow {
	user_id: string;
}

interface JobRow {
	attempt_count: number;
	cancel_requested_at: Date | null;
	id: string;
	lease_expires_at: Date | null;
	mode: 'edit' | 'generation';
	model: string;
	new_api_user_id: string;
	params: unknown;
	prompt: string | null;
	requested_outputs: number;
	reservation_bytes: string;
	status: ExecutionJobStatus;
	token_id: string;
	user_id: string;
	worker_lease_id: string | null;
}

interface InputFileRow {
	height: number;
	id: string;
	kind: 'mask' | 'reference';
	mime_type: string;
	position: number;
	sha256: Buffer;
	size_bytes: string;
	storage_key: string;
	width: number;
}

interface SettingRow {
	key: string;
	value: unknown;
}

interface CountRow {
	global_count: string;
	user_count: string;
}

interface AttemptRow {
	attempt_number: number;
	availability_epoch: string | null;
	id: string;
	integration_revision: string | null;
	request_dispatched_at: Date | null;
	request_id: string | null;
	retry_budget_consumed: boolean;
	status: 'failed' | 'not_forwarded' | 'started' | 'succeeded' | 'uncertain';
}

interface IntegrationGateRow {
	availability: 'available' | 'unavailable' | 'unknown';
	availability_epoch: string;
	current_revision: string | null;
	generation_service_paused: boolean;
	lifecycle: 'paired' | 'unconfigured';
	worker_url: string | null;
}

interface IntegrationGate {
	availability: IntegrationGateRow['availability'];
	availabilityEpoch: number;
	currentRevision: number | null;
	paused: boolean;
	workerUrl: string | null;
	lifecycle: IntegrationGateRow['lifecycle'];
}

type GateDeferral = 'integration_unavailable' | 'paused';

interface AccountRow {
	reserved_bytes: string;
	result_bytes: string;
	temporary_bytes: string;
}

interface QuotaRow {
	mode: 'fixed' | 'inherit' | 'unlimited';
	quota_bytes: string | null;
}

interface BillingCandidateRow {
	id: string;
	job_id: string;
	lookup_attempts: number;
	model: string;
	new_api_user_id: string;
	request_id: string;
	token_id: string;
}

interface BillingLeaseRow {
	lookup_lease_expires_at: Date | null;
	lookup_lease_id: string | null;
	status: 'found' | 'not_found' | 'pending';
}

interface RecoveryCandidateRow extends JobIdentityRow {
	id: string;
	lease_cursor: string;
}

interface AccountPolicy {
	account: AccountRow;
	effectiveQuota: bigint | null;
	retentionDays: number;
}

function invalid(message: string): ExecutionRepositoryError {
	return new ExecutionRepositoryError('INVALID_INPUT', message);
}

function invariant(message: string): ExecutionRepositoryError {
	return new ExecutionRepositoryError('INVARIANT_VIOLATION', message);
}

function unavailable(cause: unknown): ExecutionRepositoryError {
	return new ExecutionRepositoryError('UNAVAILABLE', 'Execution repository is unavailable', cause);
}

function assertUuid(value: string, field: string): string {
	if (typeof value !== 'string' || !UUID_PATTERN.test(value)) throw invalid(`${field} is invalid`);
	return value;
}

function assertRequestId(value: string): string {
	if (typeof value !== 'string' || !REQUEST_ID_PATTERN.test(value)) throw invalid('requestId is invalid');
	return value;
}

function assertErrorCode(value: string | null, field = 'errorCode'): string | null {
	if (value !== null && (typeof value !== 'string' || !ERROR_CODE_PATTERN.test(value))) {
		throw invalid(`${field} is invalid`);
	}
	return value;
}

function assertHttpStatus(value: number | null): number | null {
	if (value !== null && (!Number.isSafeInteger(value) || value < 100 || value > 599)) {
		throw invalid('httpStatus is invalid');
	}
	return value;
}

function assertDuration(value: number | undefined, fallback: number, field: string): number {
	const duration = value ?? fallback;
	if (!Number.isSafeInteger(duration) || duration < 1_000 || duration > MAX_LEASE_MS) {
		throw invalid(`${field} is invalid`);
	}
	return duration;
}

function assertLimit(value: number | undefined, fallback: number): number {
	const limit = value ?? fallback;
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_SCAN_LIMIT) throw invalid('limit is invalid');
	return limit;
}

function assertRecoveryCursor(value: RecoverExpiredCursor | undefined): RecoverExpiredCursor | undefined {
	if (value === undefined) return undefined;
	if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid('recovery cursor is invalid');
	const id = assertUuid(value.id, 'recovery cursor id');
	if (
		typeof value.leaseExpiresAt !== 'string' ||
		value.leaseExpiresAt.length < 1 ||
		value.leaseExpiresAt.length > 64 ||
		!Number.isFinite(Date.parse(value.leaseExpiresAt))
	) {
		throw invalid('recovery cursor timestamp is invalid');
	}
	return { id, leaseExpiresAt: value.leaseExpiresAt };
}

function checkedNow(source: () => Date): Date {
	const value = source();
	if (!(value instanceof Date) || !Number.isFinite(value.getTime())) throw invalid('clock returned an invalid date');
	return new Date(value.getTime());
}

function plusMilliseconds(value: Date, milliseconds: number): Date {
	const result = new Date(value.getTime() + milliseconds);
	if (!Number.isFinite(result.getTime())) throw invalid('lease expiry is invalid');
	return result;
}

function plusDays(value: Date, days: number): Date {
	if (!Number.isSafeInteger(days) || days < 0 || days > MAX_RETENTION_DAYS) {
		throw invariant('retention_days is invalid');
	}
	const milliseconds = BigInt(days) * 86_400_000n;
	if (milliseconds > BigInt(Number.MAX_SAFE_INTEGER)) throw invariant('retention_days is too large');
	const result = new Date(value.getTime() + Number(milliseconds));
	if (!Number.isFinite(result.getTime())) throw invariant('retention expiry is invalid');
	return result;
}

function parseNonNegativeBigInt(value: string, field: string): bigint {
	if (!/^(?:0|[1-9]\d*)$/.test(value)) throw invariant(`${field} is invalid`);
	const parsed = BigInt(value);
	if (parsed > MAX_DB_BIGINT) throw invariant(`${field} is outside PostgreSQL bigint range`);
	return parsed;
}

function parseSafeInteger(value: string, field: string): number {
	const parsed = parseNonNegativeBigInt(value, field);
	if (parsed > BigInt(Number.MAX_SAFE_INTEGER)) throw invariant(`${field} is outside the safe integer range`);
	return Number(parsed);
}

function assertSafeInteger(value: number, field: string, minimum: number): number {
	if (!Number.isSafeInteger(value) || value < minimum) throw invalid(`${field} is invalid`);
	return value;
}

function settingInteger(settings: Map<string, unknown>, key: string, minimum: number): number {
	const value = settings.get(key);
	if (!Number.isSafeInteger(value) || (value as number) < minimum) throw invariant(`${key} is invalid`);
	return value as number;
}

function normalizedInternalUrl(value: unknown): string | null {
	if (typeof value !== 'string' || value.trim().length === 0) return null;
	try {
		const parsed = new URL(value.trim());
		if (
			(parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
			parsed.username ||
			parsed.password ||
			parsed.pathname !== '/' ||
			parsed.search ||
			parsed.hash
		) {
			return null;
		}
		return parsed.origin;
	} catch {
		return null;
	}
}

function gateDeferral(
	gate: IntegrationGate,
	expected?: Readonly<{ availabilityEpoch: number; integrationRevision: number }>
): GateDeferral | null {
	if (
		gate.lifecycle !== 'paired' ||
		gate.currentRevision === null ||
		gate.availability !== 'available' ||
		gate.workerUrl === null ||
		(expected !== undefined &&
			(gate.currentRevision !== expected.integrationRevision ||
				gate.availabilityEpoch !== expected.availabilityEpoch))
	) {
		return 'integration_unavailable';
	}
	return gate.paused ? 'paused' : null;
}

function parseParams(value: unknown): Readonly<Record<string, unknown>> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) throw invariant('job params are invalid');
	return Object.freeze({ ...(value as Record<string, unknown>) });
}

function mapInput(row: InputFileRow): ExecutionInputFile {
	return {
		height: row.height,
		id: row.id,
		kind: row.kind,
		mimeType: row.mime_type,
		position: row.position,
		sha256: Buffer.from(row.sha256),
		sizeBytes: parseSafeInteger(row.size_bytes, 'input size'),
		storageKey: row.storage_key,
		width: row.width
	};
}

function validateOutput(image: GeneratedImageSettlement, jobId: string): void {
	assertUuid(image.id, 'image.id');
	if (!Number.isSafeInteger(image.position) || image.position < 0 || image.position > 9) {
		throw invalid('image.position is invalid');
	}
	if (!Number.isSafeInteger(image.sizeBytes) || image.sizeBytes < 1 || image.sizeBytes > MAX_OUTPUT_BYTES) {
		throw invalid('image.sizeBytes is invalid');
	}
	if (
		!Number.isSafeInteger(image.width) ||
		!Number.isSafeInteger(image.height) ||
		image.width < 1 ||
		image.height < 1 ||
		BigInt(image.width) * BigInt(image.height) > BigInt(MAX_OUTPUT_PIXELS)
	) {
		throw invalid('image dimensions are invalid');
	}
	if (!(image.sha256 instanceof Uint8Array) || image.sha256.byteLength !== 32) {
		throw invalid('image.sha256 is invalid');
	}
	const match = STORAGE_KEY_PATTERN.exec(image.storageKey);
	if (!match || match[2] !== jobId || match[3] !== image.id) throw invalid('image.storageKey is invalid');
	const extension = match[4];
	const expectedMime = extension === 'png' ? 'image/png' : extension === 'webp' ? 'image/webp' : 'image/jpeg';
	if (image.mimeType !== expectedMime) throw invalid('image MIME and storage key disagree');
}

function checkedSettlement(input: SettleExecutionInput): void {
	assertUuid(input.jobId, 'jobId');
	assertUuid(input.leaseId, 'leaseId');
	if (!['cancelled', 'failed', 'succeeded', 'uncertain'].includes(input.status)) throw invalid('status is invalid');
	assertErrorCode(input.errorCode);
	if (input.errorMessage !== null && (typeof input.errorMessage !== 'string' || input.errorMessage.length > 2_000)) {
		throw invalid('errorMessage is invalid');
	}
	if (input.attempt) {
		assertUuid(input.attempt.id, 'attempt.id');
		assertErrorCode(input.attempt.errorCode, 'attempt.errorCode');
		assertHttpStatus(input.attempt.httpStatus);
		if (!['failed', 'succeeded', 'uncertain'].includes(input.attempt.status)) {
			throw invalid('attempt.status is invalid');
		}
	}
	if (!Array.isArray(input.images)) throw invalid('images are invalid');
	if (input.status === 'succeeded') {
		if (!input.attempt || input.attempt.status !== 'succeeded' || input.images.length === 0) {
			throw invalid('successful settlement requires a successful attempt and outputs');
		}
	} else if (input.images.length !== 0) {
		throw invalid('terminal failure or cancellation cannot settle output images');
	}
	const positions = new Set<number>();
	const ids = new Set<string>();
	for (const image of input.images) {
		validateOutput(image, input.jobId);
		if (positions.has(image.position) || ids.has(image.id)) throw invalid('output images are duplicated');
		positions.add(image.position);
		ids.add(image.id);
	}
}

function normalizeError(error: unknown): ExecutionRepositoryError {
	return error instanceof ExecutionRepositoryError ? error : unavailable(error);
}

export class ExecutionRepository {
	readonly #now: () => Date;
	readonly #useDatabaseLeaseClock: boolean;

	constructor(
		private readonly pool: Pool,
		options: ExecutionRepositoryOptions = {}
	) {
		this.#now = options.now ?? (() => new Date());
		this.#useDatabaseLeaseClock = options.now === undefined;
	}

	private async transaction<T>(operation: (client: PoolClient) => Promise<T>): Promise<T> {
		let client: PoolClient;
		try {
			client = await this.pool.connect();
		} catch (error) {
			throw unavailable(error);
		}
		let transactionOpen = false;
		let released = false;
		const release = (destroy: boolean): void => {
			if (released) return;
			released = true;
			client.release(destroy);
		};
		try {
			await client.query('BEGIN');
			transactionOpen = true;
			const result = await operation(client);
			try {
				await client.query('COMMIT');
				transactionOpen = false;
				release(false);
				return result;
			} catch (error) {
				transactionOpen = false;
				release(true);
				throw new ExecutionRepositoryError(
					'COMMIT_OUTCOME_UNKNOWN',
					'Execution transaction commit outcome is unknown',
					error
				);
			}
		} catch (error) {
			if (transactionOpen) {
				try {
					await client.query('ROLLBACK');
					transactionOpen = false;
				} catch {
					release(true);
				}
			}
			release(transactionOpen);
			throw normalizeError(error);
		}
	}

	private async jobUserId(client: PoolClient, jobId: string): Promise<string | null> {
		const result = await client.query<JobIdentityRow>('SELECT user_id FROM image_jobs WHERE id = $1', [jobId]);
		return result.rows[0]?.user_id ?? null;
	}

	private async lockIntegrationGate(client: PoolClient): Promise<IntegrationGate> {
		const result = await client.query<IntegrationGateRow>(
			`SELECT control.lifecycle, control.current_revision::text, control.availability,
			        control.availability_epoch::text, control.generation_service_paused,
			        revision.worker_url
			 FROM integration_control AS control
			 LEFT JOIN integration_revisions AS revision
			   ON revision.revision = control.current_revision AND revision.phase = 'acked'
			 WHERE control.singleton = true
			 FOR SHARE OF control`
		);
		const row = result.rows[0];
		if (!row) throw invariant('integration control row is missing');
		const currentRevision =
			row.current_revision === null
				? null
				: parseSafeInteger(row.current_revision, 'integration revision');
		if (currentRevision !== null && currentRevision < 1) {
			throw invariant('integration revision is invalid');
		}
		return {
			availability: row.availability,
			availabilityEpoch: parseSafeInteger(row.availability_epoch, 'availability epoch'),
			currentRevision,
			lifecycle: row.lifecycle,
			paused: row.generation_service_paused,
			workerUrl: normalizedInternalUrl(row.worker_url)
		};
	}

	private async nextAuditAttemptNumber(client: PoolClient, jobId: string): Promise<number> {
		const result = await client.query<{ attempt_number: number }>(
			`SELECT attempt_number
			 FROM job_attempts
			 WHERE job_id = $1
			 ORDER BY attempt_number DESC
			 LIMIT 1`,
			[jobId]
		);
		const previous = result.rows[0]?.attempt_number ?? 0;
		if (!Number.isSafeInteger(previous) || previous < 0 || previous >= MAX_AUDIT_ATTEMPT_NUMBER) {
			throw invariant('attempt audit sequence is exhausted');
		}
		return previous + 1;
	}

	private async requeueOwnedJob(
		client: PoolClient,
		job: JobRow,
		reason: 'integration_unavailable' | null
	): Promise<boolean> {
		if (!job.worker_lease_id || !job.lease_expires_at) return false;
		const result = await client.query(
			`UPDATE image_jobs
			 SET status = 'queued',
			     worker_lease_id = NULL,
			     processing_started_at = NULL,
			     lease_expires_at = NULL,
			     finished_at = NULL,
			     error_code = NULL,
			     error_message = NULL,
			     deferred_reason = $3
			 WHERE id = $1 AND status = 'processing' AND worker_lease_id = $2
			   AND lease_expires_at = $4 AND cancel_requested_at IS NULL`,
			[job.id, job.worker_lease_id, reason, job.lease_expires_at]
		);
		return result.rowCount === 1;
	}

	private async lockGlobalClaim(client: PoolClient): Promise<void> {
		await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [GLOBAL_CLAIM_LOCK_NAMESPACE]);
	}

	private async lockUser(client: PoolClient, userId: string): Promise<void> {
		await client.query(
			`SELECT pg_advisory_xact_lock(
			   hashtextextended($2 || $1::uuid::text, 0)
			 )`,
			[userId, USER_JOB_LOCK_NAMESPACE]
		);
	}

	private async lockJob(client: PoolClient, jobId: string): Promise<JobRow | null> {
		const result = await client.query<JobRow>(
			`SELECT j.id, j.user_id, j.token_id::text, j.mode, j.status, j.prompt, j.model,
			        j.params, j.requested_outputs, j.reservation_bytes::text, j.attempt_count,
			        j.cancel_requested_at, j.lease_expires_at, j.worker_lease_id,
			        p.new_api_user_id::text
			 FROM image_jobs j
			 JOIN user_profiles p ON p.id = j.user_id
			 WHERE j.id = $1
			 FOR UPDATE OF j`,
			[jobId]
		);
		return result.rows[0] ?? null;
	}

	private async lockedLeaseNow(client: PoolClient): Promise<Date> {
		if (!this.#useDatabaseLeaseClock) return checkedNow(this.#now);
		const result = await client.query<{ current_time: Date }>(
			'SELECT clock_timestamp() AS current_time'
		);
		const value = result.rows[0]?.current_time;
		if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
			throw invariant('database clock returned an invalid date');
		}
		return new Date(value.getTime());
	}

	private async ownedBillingLeaseNow(
		client: PoolClient,
		recordId: string,
		leaseId: string
	): Promise<Date | null> {
		const result = await client.query<BillingLeaseRow>(
			`SELECT status, lookup_lease_id, lookup_lease_expires_at
			 FROM job_billing_records
			 WHERE id = $1
			 FOR UPDATE`,
			[recordId]
		);
		const row = result.rows[0];
		if (
			!row ||
			(row.status !== 'pending' && row.status !== 'not_found') ||
			row.lookup_lease_id !== leaseId
		) {
			return null;
		}
		if (
			!(row.lookup_lease_expires_at instanceof Date) ||
			!Number.isFinite(row.lookup_lease_expires_at.getTime())
		) {
			throw invariant('billing lease expiry is invalid');
		}
		const now = await this.lockedLeaseNow(client);
		return row.lookup_lease_expires_at.getTime() > now.getTime() ? now : null;
	}

	private isLeaseOwner(job: JobRow, leaseId: string, now: Date): boolean {
		return (
			job.status === 'processing' &&
			job.worker_lease_id === leaseId &&
			job.lease_expires_at !== null &&
			job.lease_expires_at.getTime() > now.getTime()
		);
	}

	async claim(input: ClaimExecutionInput): Promise<ClaimExecutionResult> {
		const jobIdValue = assertUuid(input.jobId, 'jobId');
		const leaseIdValue = assertUuid(input.leaseId, 'leaseId');
		const duration = assertDuration(input.leaseDurationMs, DEFAULT_EXECUTION_LEASE_MS, 'leaseDurationMs');

		return this.transaction(async (client) => {
			const userId = await this.jobUserId(client, jobIdValue);
			if (!userId) return { kind: 'missing' };
			const integrationGate = await this.lockIntegrationGate(client);
			await this.lockGlobalClaim(client);
			await this.lockUser(client, userId);
			const job = await this.lockJob(client, jobIdValue);
			if (!job) return { kind: 'missing' };
			if (job.status !== 'queued') return { kind: 'not_queued', status: job.status };
			const deferral = gateDeferral(integrationGate);
			if (deferral === 'integration_unavailable') {
				await client.query(
					`UPDATE image_jobs
					 SET deferred_reason = 'integration_unavailable'
					 WHERE id = $1 AND status = 'queued'`,
					[jobIdValue]
				);
				return { kind: deferral };
			}
			if (deferral === 'paused') return { kind: deferral };

			const settingResult = await client.query<SettingRow>(
				`SELECT key, value
				 FROM app_settings
				 WHERE key = ANY($1::text[])
				 ORDER BY key
				 FOR SHARE`,
				[['per_user_running_limit', 'worker_concurrency']]
			);
			const settings = new Map(settingResult.rows.map((row) => [row.key, row.value]));
			if (settings.size !== 2) throw invariant('execution settings are incomplete');
			const userLimit = settingInteger(settings, 'per_user_running_limit', 0);
			const globalLimit = settingInteger(settings, 'worker_concurrency', 1);

			const countResult = await client.query<CountRow>(
				`SELECT count(*) FILTER (WHERE user_id = $1)::text AS user_count,
				        count(*)::text AS global_count
				 FROM image_jobs
				 WHERE status = 'processing'`,
				[userId]
			);
			const counts = countResult.rows[0];
			if (!counts) throw invariant('execution counts are unavailable');
			if (parseSafeInteger(counts.user_count, 'user processing count') >= userLimit) {
				return { kind: 'user_limit' };
			}
			if (parseSafeInteger(counts.global_count, 'global processing count') >= globalLimit) {
				return { kind: 'global_limit' };
			}
			const now = await this.lockedLeaseNow(client);
			const leaseExpiresAt = plusMilliseconds(now, duration);

			const update = await client.query<{ lease_expires_at: Date }>(
				`UPDATE image_jobs
				 SET status = 'processing',
				     worker_lease_id = $2,
				     processing_started_at = $3,
				     lease_expires_at = $4,
				     finished_at = NULL,
				     error_code = NULL,
				     error_message = NULL,
				     deferred_reason = NULL
				 WHERE id = $1 AND status = 'queued' AND cancel_requested_at IS NULL
				 RETURNING lease_expires_at`,
				[jobIdValue, leaseIdValue, now, leaseExpiresAt]
			);
			if (update.rowCount !== 1) {
				const current = await this.lockJob(client, jobIdValue);
				return current
					? { kind: 'not_queued', status: current.status }
					: { kind: 'missing' };
			}

			const inputs = await client.query<InputFileRow>(
				`SELECT id, kind, position, storage_key, mime_type, size_bytes::text,
				        width, height, sha256
				 FROM job_input_files
				 WHERE job_id = $1 AND delete_state = 'active'
				 ORDER BY kind, position, id`,
				[jobIdValue]
			);
			const claimed: ClaimedExecutionJob = {
				attemptCount: job.attempt_count,
				availabilityEpoch: integrationGate.availabilityEpoch,
				id: job.id,
				inputs: inputs.rows.map(mapInput),
				integrationRevision: integrationGate.currentRevision!,
				leaseExpiresAt: update.rows[0]?.lease_expires_at ?? leaseExpiresAt,
				leaseId: leaseIdValue,
				mode: job.mode,
				model: job.model,
				newApiUserId: parseSafeInteger(job.new_api_user_id, 'New API user ID'),
				newApiInternalUrl: integrationGate.workerUrl!,
				params: parseParams(job.params),
				prompt: job.prompt,
				requestedOutputs: job.requested_outputs,
				reservationBytes: parseSafeInteger(job.reservation_bytes, 'job reservation'),
				status: 'processing',
				tokenId: parseSafeInteger(job.token_id, 'token ID'),
				userId: job.user_id
			};
			return { job: claimed, kind: 'claimed', leaseId: leaseIdValue };
		});
	}

	async heartbeat(input: ClaimExecutionInput): Promise<boolean> {
		const jobId = assertUuid(input.jobId, 'jobId');
		const leaseId = assertUuid(input.leaseId, 'leaseId');
		const duration = assertDuration(input.leaseDurationMs, DEFAULT_EXECUTION_LEASE_MS, 'leaseDurationMs');
		return this.transaction(async (client) => {
			const userId = await this.jobUserId(client, jobId);
			if (!userId) return false;
			await this.lockUser(client, userId);
			const job = await this.lockJob(client, jobId);
			const now = await this.lockedLeaseNow(client);
			if (!job || !this.isLeaseOwner(job, leaseId, now) || job.cancel_requested_at !== null) {
				return false;
			}
			const expiresAt = plusMilliseconds(now, duration);
			const result = await client.query(
				`UPDATE image_jobs
				 SET lease_expires_at = $3
				 WHERE id = $1 AND status = 'processing' AND worker_lease_id = $2
				   AND cancel_requested_at IS NULL`,
				[jobId, leaseId, expiresAt]
			);
			return result.rowCount === 1;
		});
	}

	async startAttempt(input: StartAttemptInput): Promise<StartAttemptResult> {
		const attemptId = assertUuid(input.attemptId, 'attemptId');
		const availabilityEpoch = assertSafeInteger(input.availabilityEpoch, 'availabilityEpoch', 0);
		const integrationRevision = assertSafeInteger(
			input.integrationRevision,
			'integrationRevision',
			1
		);
		const jobId = assertUuid(input.jobId, 'jobId');
		const leaseId = assertUuid(input.leaseId, 'leaseId');
		const requestId = assertRequestId(input.requestId);
		return this.transaction(async (client) => {
			const userId = await this.jobUserId(client, jobId);
			if (!userId) return { kind: 'stale' };
			const integrationGate = await this.lockIntegrationGate(client);
			await this.lockUser(client, userId);
			const job = await this.lockJob(client, jobId);
			if (!job || job.cancel_requested_at !== null) return { kind: 'stale' };
			const now = await this.lockedLeaseNow(client);
			if (!this.isLeaseOwner(job, leaseId, now)) return { kind: 'stale' };
			// A duplicate start call must never requeue a job that already owns an
			// active attempt. Otherwise the attempt would remain `started` after the
			// job returns to `queued`, and expiry recovery would no longer see it.
			const active = await client.query(
				"SELECT 1 FROM job_attempts WHERE job_id = $1 AND status = 'started' FOR UPDATE",
				[jobId]
			);
			if ((active.rowCount ?? 0) !== 0) return { kind: 'stale' };
			const deferral = gateDeferral(integrationGate, { availabilityEpoch, integrationRevision });
			if (deferral) {
				const requeued = await this.requeueOwnedJob(
					client,
					job,
					deferral === 'integration_unavailable' ? deferral : null
				);
				return { kind: requeued ? deferral : 'stale' };
			}
			if (job.attempt_count >= MAX_EXECUTION_ATTEMPTS) return { kind: 'attempt_limit' };
			const attemptNumber = await this.nextAuditAttemptNumber(client, jobId);
			await client.query(
				`INSERT INTO job_attempts
				 (id, job_id, attempt_number, request_id, status, started_at,
				  integration_revision, availability_epoch, retry_budget_consumed)
				 VALUES ($1, $2, $3, $4, 'started', $5, $6, $7, false)`,
				[attemptId, jobId, attemptNumber, requestId, now, integrationRevision, availabilityEpoch]
			);
			const update = await client.query(
				`UPDATE image_jobs
				 SET last_request_id = $3
				 WHERE id = $1 AND status = 'processing' AND worker_lease_id = $2`,
				[jobId, leaseId, requestId]
			);
			if (update.rowCount !== 1) throw invariant('attempt fence changed while locked');
			return { attemptNumber, id: attemptId, kind: 'started', requestId };
		});
	}

	async markDispatched(input: {
		attemptId: string;
		jobId: string;
		leaseId: string;
	}): Promise<MarkDispatchedResult> {
		const attemptId = assertUuid(input.attemptId, 'attemptId');
		const jobId = assertUuid(input.jobId, 'jobId');
		const leaseId = assertUuid(input.leaseId, 'leaseId');
		return this.transaction(async (client) => {
			const userId = await this.jobUserId(client, jobId);
			if (!userId) return { kind: 'stale' };
			const integrationGate = await this.lockIntegrationGate(client);
			await this.lockUser(client, userId);
			const job = await this.lockJob(client, jobId);
			const now = await this.lockedLeaseNow(client);
			if (!job || !this.isLeaseOwner(job, leaseId, now) || job.cancel_requested_at !== null) {
				return { kind: 'stale' };
			}
			const attempt = await this.lockAttempt(client, job, attemptId);
			if (!attempt || attempt.status !== 'started') return { kind: 'stale' };
			if (attempt.integration_revision === null || attempt.availability_epoch === null) {
				throw invariant('attempt integration fence is missing');
			}
			const deferral = gateDeferral(integrationGate, {
				availabilityEpoch: parseSafeInteger(attempt.availability_epoch, 'attempt availability epoch'),
				integrationRevision: parseSafeInteger(attempt.integration_revision, 'attempt integration revision')
			});
			if (deferral) {
				if (attempt.request_dispatched_at !== null || attempt.retry_budget_consumed) {
					throw invariant('a dispatched attempt cannot be deferred as unopened');
				}
				const attemptUpdate = await client.query(
					`UPDATE job_attempts
					 SET status = 'not_forwarded', error_code = $2, finished_at = $3
					 WHERE id = $1 AND status = 'started' AND request_dispatched_at IS NULL
					   AND retry_budget_consumed = false`,
					[
						attemptId,
						deferral === 'paused' ? 'GENERATION_SERVICE_PAUSED' : 'INTEGRATION_GATE_CLOSED',
						now
					]
				);
				if (attemptUpdate.rowCount !== 1) throw invariant('attempt changed while deferring dispatch');
				const requeued = await this.requeueOwnedJob(
					client,
					job,
					deferral === 'integration_unavailable' ? deferral : null
				);
				return { kind: requeued ? deferral : 'stale' };
			}
			if (attempt.request_dispatched_at !== null) {
				if (!attempt.retry_budget_consumed) throw invariant('dispatch fence did not consume retry budget');
				return { kind: 'dispatched' };
			}
			if (attempt.retry_budget_consumed) throw invariant('undispatched attempt consumed retry budget');
			if (job.attempt_count >= MAX_EXECUTION_ATTEMPTS) throw invariant('attempt budget is exhausted');
			const result = await client.query(
				`UPDATE job_attempts
				 SET request_dispatched_at = $3, retry_budget_consumed = true
				 WHERE id = $1 AND job_id = $2 AND status = 'started'
				   AND request_dispatched_at IS NULL AND retry_budget_consumed = false
				 RETURNING id`,
				[attemptId, jobId, now]
			);
			if (result.rowCount !== 1) throw invariant('attempt dispatch fence changed while locked');
			const jobUpdate = await client.query(
				`UPDATE image_jobs
				 SET attempt_count = attempt_count + 1, last_request_id = $3
				 WHERE id = $1 AND status = 'processing' AND worker_lease_id = $2
				   AND attempt_count < $4`,
				[jobId, leaseId, attempt.request_id, MAX_EXECUTION_ATTEMPTS]
			);
			if (jobUpdate.rowCount !== 1) throw invariant('job attempt budget changed while dispatching');
			return { kind: 'dispatched' };
		});
	}

	private async lockAttempt(client: PoolClient, job: JobRow, attemptId: string): Promise<AttemptRow | null> {
		const result = await client.query<AttemptRow>(
			`SELECT id, attempt_number, request_id, status, request_dispatched_at,
			        integration_revision::text, availability_epoch::text, retry_budget_consumed
			 FROM job_attempts
			 WHERE id = $1 AND job_id = $2
			 FOR UPDATE`,
			[attemptId, job.id]
		);
		return result.rows[0] ?? null;
	}

	async retryNotForwarded(input: RetryNotForwardedInput): Promise<RetryNotForwardedResult> {
		const attemptId = assertUuid(input.attemptId, 'attemptId');
		const jobId = assertUuid(input.jobId, 'jobId');
		const leaseId = assertUuid(input.leaseId, 'leaseId');
		const errorCode = assertErrorCode(input.errorCode);
		if (errorCode === null) throw invalid('errorCode is invalid');
		const httpStatus = assertHttpStatus(input.httpStatus);
		const nextAttemptId = assertUuid(input.nextAttempt.attemptId, 'nextAttempt.attemptId');
		const nextRequestId = assertRequestId(input.nextAttempt.requestId);
		const duration = assertDuration(input.leaseDurationMs, DEFAULT_EXECUTION_LEASE_MS, 'leaseDurationMs');
		return this.transaction(async (client) => {
			const userId = await this.jobUserId(client, jobId);
			if (!userId) return { kind: 'stale' };
			const integrationGate = await this.lockIntegrationGate(client);
			await this.lockUser(client, userId);
			const job = await this.lockJob(client, jobId);
			if (!job) return { kind: 'stale' };
			const attempt = await this.lockAttempt(client, job, attemptId);
			if (!attempt || attempt.status !== 'started') return { kind: 'stale' };
			const now = await this.lockedLeaseNow(client);
			if (!this.isLeaseOwner(job, leaseId, now)) return { kind: 'stale' };
			await client.query(
				`UPDATE job_attempts
				 SET status = 'not_forwarded', request_dispatched_at = NULL,
				     http_status = $2, error_code = $3, finished_at = $4
				 WHERE id = $1 AND status = 'started'`,
				[attemptId, httpStatus, errorCode, now]
			);
			if (job.cancel_requested_at !== null) {
				const terminalPolicy = await this.accountPolicy(client, job);
				await this.finishJobAndAccount(
					client,
					job,
					{
						errorCode: null,
						errorMessage: null,
						finishedAt: now,
						lastRequestId: attempt.request_id,
						resultBytesToAdd: 0n,
						status: 'cancelled'
					},
					terminalPolicy
				);
				return { kind: 'cancelled' };
			}

			if (job.attempt_count >= MAX_EXECUTION_ATTEMPTS) {
				const terminalPolicy = await this.accountPolicy(client, job);
				await this.finishJobAndAccount(
					client,
					job,
					{
						errorCode: 'UPSTREAM_RETRY_EXHAUSTED',
						errorMessage: 'Upstream request could not be forwarded after safe retries.',
						finishedAt: now,
						resultBytesToAdd: 0n,
						status: 'failed'
					},
					terminalPolicy
				);
				return { kind: 'exhausted' };
			}

			if (attempt.integration_revision === null || attempt.availability_epoch === null) {
				throw invariant('attempt integration fence is missing');
			}
			const deferral = gateDeferral(integrationGate, {
				availabilityEpoch: parseSafeInteger(attempt.availability_epoch, 'attempt availability epoch'),
				integrationRevision: parseSafeInteger(attempt.integration_revision, 'attempt integration revision')
			});
			if (deferral) {
				const requeued = await this.requeueOwnedJob(
					client,
					job,
					deferral === 'integration_unavailable' ? deferral : null
				);
				return { kind: requeued ? deferral : 'stale' };
			}

			const nextNumber = await this.nextAuditAttemptNumber(client, jobId);
			await client.query(
				`INSERT INTO job_attempts
				 (id, job_id, attempt_number, request_id, status, started_at,
				  integration_revision, availability_epoch, retry_budget_consumed)
				 VALUES ($1, $2, $3, $4, 'started', $5, $6, $7, false)`,
				[
					nextAttemptId,
					jobId,
					nextNumber,
					nextRequestId,
					now,
					integrationGate.currentRevision,
					integrationGate.availabilityEpoch
				]
			);
			const update = await client.query(
				`UPDATE image_jobs
				 SET last_request_id = $3, lease_expires_at = $4
				 WHERE id = $1 AND status = 'processing' AND worker_lease_id = $2`,
				[jobId, leaseId, nextRequestId, plusMilliseconds(now, duration)]
			);
			if (update.rowCount !== 1) throw invariant('retry fence changed while locked');
			return {
				attempt: { id: nextAttemptId, number: nextNumber, requestId: nextRequestId },
				kind: 'retried'
			};
		});
	}

	async settleNotForwarded(input: SettleNotForwardedInput): Promise<SettlementResult> {
		const attemptId = assertUuid(input.attemptId, 'attemptId');
		const jobId = assertUuid(input.jobId, 'jobId');
		const leaseId = assertUuid(input.leaseId, 'leaseId');
		const errorCode = assertErrorCode(input.errorCode);
		if (errorCode === null) throw invalid('errorCode is invalid');
		const httpStatus = assertHttpStatus(input.httpStatus);

		return this.transaction(async (client) => {
			const userId = await this.jobUserId(client, jobId);
			if (!userId) return { kind: 'stale' };
			const integrationGate = await this.lockIntegrationGate(client);
			await this.lockUser(client, userId);
			const job = await this.lockJob(client, jobId);
			if (!job) return { kind: 'stale' };
			if (['cancelled', 'failed', 'succeeded', 'uncertain'].includes(job.status)) {
				return { kind: 'already_terminal', status: job.status as TerminalExecutionJobStatus };
			}
			const attempt = await this.lockAttempt(client, job, attemptId);
			if (!attempt || attempt.status !== 'started') return { kind: 'stale' };

			const now = await this.lockedLeaseNow(client);
			if (!this.isLeaseOwner(job, leaseId, now)) return { kind: 'stale' };
			let deferral: GateDeferral | null = null;
			if (!attempt.retry_budget_consumed) {
				if (attempt.integration_revision === null || attempt.availability_epoch === null) {
					throw invariant('attempt integration fence is missing');
				}
				deferral = gateDeferral(integrationGate, {
					availabilityEpoch: parseSafeInteger(
						attempt.availability_epoch,
						'attempt availability epoch'
					),
					integrationRevision: parseSafeInteger(
						attempt.integration_revision,
						'attempt integration revision'
					)
				});
			}
			const attemptUpdate = await client.query(
				`UPDATE job_attempts
				 SET status = 'not_forwarded', request_dispatched_at = NULL,
				     http_status = $2, error_code = $3, finished_at = $4
				 WHERE id = $1 AND status = 'started'`,
				[attemptId, httpStatus, errorCode, now]
			);
			if (attemptUpdate.rowCount !== 1) throw invariant('attempt changed while locked');
			if (job.cancel_requested_at === null && deferral) {
				const requeued = await this.requeueOwnedJob(
					client,
					job,
					deferral === 'integration_unavailable' ? deferral : null
				);
				return requeued ? { kind: 'deferred', reason: deferral } : { kind: 'stale' };
			}
			const policy = await this.accountPolicy(client, job);
			const finalStatus: TerminalExecutionJobStatus =
				job.cancel_requested_at === null ? 'failed' : 'cancelled';
			await this.finishJobAndAccount(
				client,
				job,
				{
					errorCode: finalStatus === 'cancelled' ? null : errorCode,
					errorMessage: finalStatus === 'cancelled' ? null : 'The image request could not be forwarded.',
					finishedAt: now,
					lastRequestId: attempt.request_id,
					resultBytesToAdd: 0n,
					status: finalStatus
				},
				policy
			);
			return { kind: 'settled', status: finalStatus };
		});
	}

	private async accountPolicy(
		client: PoolClient,
		job: JobRow
	): Promise<AccountPolicy> {
		const accountResult = await client.query<AccountRow>(
			`SELECT result_bytes::text, temporary_bytes::text, reserved_bytes::text
			 FROM storage_accounts
			 WHERE user_id = $1
			 FOR UPDATE`,
			[job.user_id]
		);
		const account = accountResult.rows[0];
		if (!account) throw invariant('storage account is missing');
		const quotaResult = await client.query<QuotaRow>(
			`SELECT mode, quota_bytes::text
			 FROM user_storage_quotas
			 WHERE user_id = $1
			 FOR SHARE`,
			[job.user_id]
		);
		const settingResult = await client.query<SettingRow>(
			`SELECT key, value
			 FROM app_settings
			 WHERE key = ANY($1::text[])
			 ORDER BY key
			 FOR SHARE`,
			[['default_quota_bytes', 'retention_days']]
		);
		const settings = new Map(settingResult.rows.map((row) => [row.key, row.value]));
		if (settings.size !== 2) throw invariant('storage settings are incomplete');
		const defaultQuota = settings.get('default_quota_bytes');
		const retentionDays = settings.get('retention_days');
		if (
			!Number.isSafeInteger(retentionDays) ||
			(retentionDays as number) < 0 ||
			(retentionDays as number) > MAX_RETENTION_DAYS
		) {
			throw invariant('retention_days is invalid');
		}
		const quota = quotaResult.rows[0];
		if (quota?.mode === 'unlimited') {
			return { account, effectiveQuota: null, retentionDays: retentionDays as number };
		}
		if (quota?.mode === 'fixed') {
			if (quota.quota_bytes === null) throw invariant('fixed quota is missing');
			return {
				account,
				effectiveQuota: parseNonNegativeBigInt(quota.quota_bytes, 'fixed quota'),
				retentionDays: retentionDays as number
			};
		}
		if (!Number.isSafeInteger(defaultQuota) || (defaultQuota as number) < 0) {
			throw invariant('default quota is invalid');
		}
		return {
			account,
			effectiveQuota: BigInt(defaultQuota as number),
			retentionDays: retentionDays as number
		};
	}

	private async finishJobAndAccount(
		client: PoolClient,
		job: JobRow,
		input: {
			errorCode: string | null;
			errorMessage: string | null;
			finishedAt: Date;
			lastRequestId?: string | null;
			resultBytesToAdd: bigint;
			status: TerminalExecutionJobStatus;
		},
		lockedPolicy?: AccountPolicy
	): Promise<void> {
		const { account, effectiveQuota } = lockedPolicy ?? await this.accountPolicy(client, job);
		const reservation = parseNonNegativeBigInt(job.reservation_bytes, 'job reservation');
		const reserved = parseNonNegativeBigInt(account.reserved_bytes, 'account reservation');
		const resultBytes = parseNonNegativeBigInt(account.result_bytes, 'account result bytes');
		const temporaryBytes = parseNonNegativeBigInt(account.temporary_bytes, 'account temporary bytes');
		if (reserved < reservation) throw invariant('account reservation is lower than the job reservation');
		const nextReserved = reserved - reservation;
		const nextResult = resultBytes + input.resultBytesToAdd;
		if (nextResult > MAX_DB_BIGINT) throw invariant('account result bytes overflow');
		const total = nextResult + temporaryBytes + nextReserved;
		if (total > MAX_DB_BIGINT) throw invariant('storage account total overflows');
		const overQuota = effectiveQuota === null ? false : total > effectiveQuota;
		const accountUpdate = await client.query(
			`UPDATE storage_accounts
			 SET result_bytes = $2::bigint,
			     reserved_bytes = $3::bigint,
			     over_quota = $4
			 WHERE user_id = $1 AND reserved_bytes >= $5::bigint`,
			[job.user_id, nextResult.toString(), nextReserved.toString(), overQuota, reservation.toString()]
		);
		if (accountUpdate.rowCount !== 1) throw invariant('storage account changed while locked');

		const jobUpdate = await client.query(
			`UPDATE image_jobs
			 SET status = $3,
			     reservation_bytes = 0,
			     worker_lease_id = NULL,
			     lease_expires_at = NULL,
			     finished_at = $4,
			     error_code = $5,
			     error_message = $6,
			     last_request_id = COALESCE($7, last_request_id)
			 WHERE id = $1 AND status = 'processing' AND worker_lease_id = $2`,
			[
				job.id,
				job.worker_lease_id,
				input.status,
				input.finishedAt,
				input.errorCode,
				input.errorMessage,
				input.lastRequestId ?? null
			]
		);
		if (jobUpdate.rowCount !== 1) throw invariant('job lease changed while locked');
		await client.query(
			`UPDATE job_input_files
			 SET expires_at = COALESCE(expires_at, $2::timestamptz + interval '24 hours')
			 WHERE job_id = $1 AND delete_state <> 'deleted'`,
			[job.id, input.finishedAt]
		);
	}

	private async createPendingBilling(
		client: PoolClient,
		job: JobRow,
		attempt: AttemptRow,
		now: Date
	): Promise<void> {
		if (!attempt.request_id || !attempt.request_dispatched_at) return;
		await client.query(
			`INSERT INTO job_billing_records
			 (job_id, attempt_id, request_id, model, status, next_lookup_at, updated_at)
			 VALUES ($1, $2, $3, $4, 'pending', $5, $5)
			 ON CONFLICT (attempt_id) DO NOTHING`,
			[job.id, attempt.id, attempt.request_id, job.model, now]
		);
	}

	async settle(input: SettleExecutionInput): Promise<SettlementResult> {
		checkedSettlement(input);
		return this.transaction(async (client) => {
			const userId = await this.jobUserId(client, input.jobId);
			if (!userId) return { kind: 'stale' };
			await this.lockUser(client, userId);
			const job = await this.lockJob(client, input.jobId);
			if (!job) return { kind: 'stale' };
			if (['cancelled', 'failed', 'succeeded', 'uncertain'].includes(job.status)) {
				return { kind: 'already_terminal', status: job.status as TerminalExecutionJobStatus };
			}
			let now = await this.lockedLeaseNow(client);
			if (!this.isLeaseOwner(job, input.leaseId, now)) return { kind: 'stale' };
			if (input.status === 'succeeded' && job.cancel_requested_at !== null) {
				return { kind: 'cancel_requested' };
			}

			let attempt: AttemptRow | null = null;
			if (input.attempt) {
				attempt = await this.lockAttempt(client, job, input.attempt.id);
				if (!attempt || attempt.status !== 'started') return { kind: 'stale' };
				if (
					(input.attempt.status === 'succeeded' || input.attempt.status === 'uncertain') &&
					attempt.request_dispatched_at === null
				) {
					throw invariant('dispatched evidence is missing for the attempt outcome');
				}
			} else {
				const activeAttempt = await client.query(
					"SELECT 1 FROM job_attempts WHERE job_id = $1 AND status = 'started' FOR UPDATE",
					[job.id]
				);
				if ((activeAttempt.rowCount ?? 0) !== 0) throw invariant('started attempt must be settled explicitly');
			}

			if (input.status === 'succeeded') {
				if (input.images.length !== job.requested_outputs) throw invariant('output count does not match the job');
				for (let position = 0; position < job.requested_outputs; position += 1) {
					if (!input.images.some((image) => image.position === position)) {
						throw invariant('output positions do not match the job');
					}
				}
			}

			const policy = await this.accountPolicy(client, job);
			now = await this.lockedLeaseNow(client);
			if (!this.isLeaseOwner(job, input.leaseId, now)) return { kind: 'stale' };
			const finalStatus: TerminalExecutionJobStatus =
				job.cancel_requested_at === null ? input.status : 'cancelled';

			if (attempt && input.attempt) {
				const attemptUpdate = await client.query(
					`UPDATE job_attempts
					 SET status = $2, http_status = $3, error_code = $4, finished_at = $5
					 WHERE id = $1 AND status = 'started'`,
					[attempt.id, input.attempt.status, input.attempt.httpStatus, input.attempt.errorCode, now]
				);
				if (attemptUpdate.rowCount !== 1) throw invariant('attempt changed while locked');
			}

			let resultBytes = 0n;
			const imageExpiresAt = policy.retentionDays === 0 ? null : plusDays(now, policy.retentionDays);
			for (const image of input.images) {
				if (!image.storageKey.startsWith(`users/${job.user_id}/${job.id}/`)) {
					throw invariant('output storage key does not belong to the job user');
				}
				resultBytes += BigInt(image.sizeBytes);
				await client.query(
					`INSERT INTO generated_images
					 (id, job_id, user_id, position, storage_key, mime_type,
					  size_bytes, width, height, sha256, expires_at, created_at, updated_at)
					 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12)`,
					[
						image.id,
						job.id,
						job.user_id,
						image.position,
						image.storageKey,
						image.mimeType,
						image.sizeBytes,
						image.width,
						image.height,
						Buffer.from(image.sha256),
						imageExpiresAt,
						now
					]
				);
			}

			await this.finishJobAndAccount(client, job, {
				errorCode: finalStatus === 'cancelled' ? null : input.errorCode,
				errorMessage: finalStatus === 'cancelled' ? null : input.errorMessage,
				finishedAt: now,
				lastRequestId: attempt?.request_id ?? null,
				resultBytesToAdd: resultBytes,
				status: finalStatus
			}, policy);
			if (attempt) await this.createPendingBilling(client, job, attempt, now);
			return { kind: 'settled', status: finalStatus };
		});
	}

	private async recoverOne(jobId: string, expectedUserId: string): Promise<boolean> {
		return this.transaction(async (client) => {
			const userId = await this.jobUserId(client, jobId);
			if (!userId || userId !== expectedUserId) return false;
			const integrationGate = await this.lockIntegrationGate(client);
			await this.lockUser(client, userId);
			const job = await this.lockJob(client, jobId);
			if (!job || job.status !== 'processing' || !job.lease_expires_at) {
				return false;
			}
			const attempts = await client.query<AttemptRow>(
				`SELECT id, attempt_number, request_id, status, request_dispatched_at,
				        integration_revision::text, availability_epoch::text, retry_budget_consumed
				 FROM job_attempts
				 WHERE job_id = $1 AND status = 'started'
				 ORDER BY attempt_number
				 FOR UPDATE`,
				[jobId]
			);
			if (attempts.rows.length > 1) throw invariant('job has multiple started attempts');
			const now = await this.lockedLeaseNow(client);
			if (job.lease_expires_at.getTime() > now.getTime()) return false;
			for (const attempt of attempts.rows) {
				const status = attempt.request_dispatched_at ? 'uncertain' : 'not_forwarded';
				if (attempt.request_dispatched_at !== null && !attempt.retry_budget_consumed) {
					throw invariant('dispatched attempt did not consume retry budget');
				}
				await client.query(
					`UPDATE job_attempts
					 SET status = $2, error_code = 'WORKER_LEASE_EXPIRED', finished_at = $3,
					     retry_budget_consumed = (request_dispatched_at IS NOT NULL)
					 WHERE id = $1 AND status = 'started'`,
					[attempt.id, status, now]
				);
			}
			const cancelled = job.cancel_requested_at !== null;
			const dispatchedAttempt = attempts.rows.find(
				(attempt) => attempt.request_dispatched_at !== null
			);
			// Validate the reservation/account invariant before requeueing a
			// no-fence job; otherwise a corrupted reservation could be hidden.
			const reservation = parseNonNegativeBigInt(job.reservation_bytes, 'job reservation');
			const accountResult = await client.query<AccountRow>(
				`SELECT result_bytes::text, temporary_bytes::text, reserved_bytes::text
				 FROM storage_accounts WHERE user_id = $1 FOR UPDATE`,
				[job.user_id]
			);
			const account = accountResult.rows[0];
			if (!account) throw invariant('storage account is missing');
			const reserved = parseNonNegativeBigInt(account.reserved_bytes, 'account reservation');
			if (reserved < reservation) throw invariant('account reservation is lower than the job reservation');
			if (!cancelled && !dispatchedAttempt) {
				const reason = gateDeferral(integrationGate) === 'integration_unavailable'
					? 'integration_unavailable'
					: null;
				return this.requeueOwnedJob(client, job, reason);
			}
			if (!dispatchedAttempt && cancelled) {
				const policy = await this.accountPolicy(client, job);
				await this.finishJobAndAccount(
					client,
					job,
					{
						errorCode: null,
						errorMessage: null,
						finishedAt: now,
						lastRequestId: attempts.rows[0]?.request_id ?? null,
						resultBytesToAdd: 0n,
						status: 'cancelled'
					},
					policy
				);
				return true;
			}
			const policy = await this.accountPolicy(client, job);
			if (dispatchedAttempt) await this.createPendingBilling(client, job, dispatchedAttempt, now);
			await this.finishJobAndAccount(
				client,
				job,
				{
					errorCode: cancelled ? null : 'WORKER_LEASE_EXPIRED',
					errorMessage: cancelled ? null : 'The Worker stopped before execution could be confirmed.',
					finishedAt: now,
					lastRequestId: attempts.rows[0]?.request_id ?? null,
					resultBytesToAdd: 0n,
					status: cancelled ? 'cancelled' : 'uncertain'
				},
				policy
			);
			return true;
		});
	}

	async recoverExpired(input: RecoverExpiredInput = {}): Promise<RecoveryResult> {
		const limit = assertLimit(input.limit, 100);
		const after = assertRecoveryCursor(input.after);
		const scanNow = this.#useDatabaseLeaseClock ? null : checkedNow(this.#now);
		let candidates;
		try {
			candidates = await this.pool.query<RecoveryCandidateRow>(
				`SELECT id, user_id,
				        to_char(
				          lease_expires_at AT TIME ZONE 'UTC',
				          'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
				        ) AS lease_cursor
				 FROM image_jobs
				 WHERE status = 'processing'
				   AND lease_expires_at <= COALESCE($1::timestamptz, statement_timestamp())
				   AND (
				     $3::timestamptz IS NULL
				     OR (lease_expires_at, id) > ($3::timestamptz, $4::uuid)
				   )
				 ORDER BY lease_expires_at, id
				 LIMIT $2`,
				[scanNow, limit, after?.leaseExpiresAt ?? null, after?.id ?? null]
			);
		} catch (error) {
			throw unavailable(error);
		}
		let recovered = 0;
		let skipped = 0;
		let failed = 0;
		for (const candidate of candidates.rows) {
			try {
				if (await this.recoverOne(candidate.id, candidate.user_id)) recovered += 1;
				else skipped += 1;
			} catch {
				failed += 1;
			}
		}
		const last = candidates.rows.at(-1);
		if (last && typeof last.lease_cursor !== 'string') {
			throw invariant('recovery cursor timestamp is unavailable');
		}
		return {
			examined: candidates.rows.length,
			failed,
			nextCursor: last ? { id: last.id, leaseExpiresAt: last.lease_cursor } : null,
			recovered,
			skipped
		};
	}

	async claimBilling(input: ClaimBillingInput): Promise<BillingClaim[]> {
		const leaseId = assertUuid(input.leaseId, 'leaseId');
		const duration = assertDuration(input.leaseDurationMs, DEFAULT_BILLING_LEASE_MS, 'leaseDurationMs');
		const limit = assertLimit(input.limit, 100);
		const eligibilityNow = this.#useDatabaseLeaseClock ? null : checkedNow(this.#now);
		return this.transaction(async (client) => {
			const result = await client.query<BillingCandidateRow>(
				`SELECT b.id, b.job_id, b.request_id, b.model, b.lookup_attempts,
				        j.token_id::text, p.new_api_user_id::text
				 FROM job_billing_records b
				 JOIN image_jobs j ON j.id = b.job_id
				 JOIN user_profiles p ON p.id = j.user_id
				 WHERE b.status IN ('pending', 'not_found')
				   AND b.next_lookup_at <= COALESCE($1::timestamptz, statement_timestamp())
				   AND (
				     b.lookup_lease_expires_at IS NULL
				     OR b.lookup_lease_expires_at <= COALESCE($1::timestamptz, statement_timestamp())
				   )
				 ORDER BY b.next_lookup_at, b.id
				 FOR UPDATE OF b SKIP LOCKED
				 LIMIT $2`,
				[eligibilityNow, limit]
			);
			if (result.rows.length === 0) return [];
			const now = await this.lockedLeaseNow(client);
			const expiresAt = plusMilliseconds(now, duration);
			const ids = result.rows.map((row) => row.id);
			const update = await client.query(
				`UPDATE job_billing_records
				 SET lookup_lease_id = $2,
				     lookup_lease_expires_at = $3,
				     lookup_attempts = lookup_attempts + 1
				 WHERE id = ANY($1::uuid[])`,
				[ids, leaseId, expiresAt]
			);
			if (update.rowCount !== ids.length) throw invariant('billing claims changed while locked');
			return result.rows.map((row) => ({
				id: row.id,
				jobId: row.job_id,
				lookupAttempts: row.lookup_attempts + 1,
				model: row.model,
				newApiUserId: parseSafeInteger(row.new_api_user_id, 'New API user ID'),
				requestId: row.request_id,
				tokenId: parseSafeInteger(row.token_id, 'token ID')
			}));
		});
	}

	async completeBilling(input: CompleteBillingInput): Promise<boolean> {
		const recordId = assertUuid(input.recordId, 'recordId');
		const leaseId = assertUuid(input.leaseId, 'leaseId');
		if (input.status === 'found') {
			if (
				!Number.isSafeInteger(input.consumeQuota) ||
				input.consumeQuota < 0 ||
				!Number.isSafeInteger(input.refundQuota) ||
				input.refundQuota < 0 ||
				(input.model !== null &&
					(typeof input.model !== 'string' ||
						input.model.length < 1 ||
						input.model.length > 255)) ||
				(input.model === null && (input.consumeQuota !== 0 || input.refundQuota !== 0))
			) {
				throw invalid('billing result is invalid');
			}
			const netQuota = Math.max(0, input.consumeQuota - input.refundQuota);
			return this.transaction(async (client) => {
				const now = await this.ownedBillingLeaseNow(client, recordId, leaseId);
				if (!now) return false;
				const result = await client.query(
					`UPDATE job_billing_records
					 SET status = 'found', model = COALESCE($3, model),
					     consume_quota = $4, refund_quota = $5, net_quota = $6,
					     observed_at = $7, next_lookup_at = $7,
					     lookup_lease_id = NULL, lookup_lease_expires_at = NULL
					 WHERE id = $1 AND lookup_lease_id = $2
					   AND lookup_lease_expires_at > $7
					   AND status IN ('pending', 'not_found')`,
					[recordId, leaseId, input.model, input.consumeQuota, input.refundQuota, netQuota, now]
				);
				return result.rowCount === 1;
			});
		}

		const delay = input.nextLookupDelayMs ?? 60_000;
		if (!Number.isSafeInteger(delay) || delay < 1_000 || delay > 24 * 60 * 60 * 1_000) {
			throw invalid('nextLookupDelayMs is invalid');
		}
		return this.transaction(async (client) => {
			const now = await this.ownedBillingLeaseNow(client, recordId, leaseId);
			if (!now) return false;
			const nextLookupAt = plusMilliseconds(now, delay);
			const result = await client.query(
				`UPDATE job_billing_records
				 SET status = 'not_found',
				     consume_quota = NULL, refund_quota = NULL, net_quota = NULL, observed_at = NULL,
				     next_lookup_at = $3,
				     lookup_lease_id = NULL, lookup_lease_expires_at = NULL
				 WHERE id = $1 AND lookup_lease_id = $2
				   AND lookup_lease_expires_at > $4
				   AND status IN ('pending', 'not_found')`,
				[recordId, leaseId, nextLookupAt, now]
			);
			return result.rowCount === 1;
		});
	}

	async deferBilling(input: {
		leaseId: string;
		nextLookupDelayMs?: number;
		recordId: string;
	}): Promise<boolean> {
		const recordId = assertUuid(input.recordId, 'recordId');
		const leaseId = assertUuid(input.leaseId, 'leaseId');
		const delay = input.nextLookupDelayMs ?? 60_000;
		if (!Number.isSafeInteger(delay) || delay < 1_000 || delay > 24 * 60 * 60 * 1_000) {
			throw invalid('nextLookupDelayMs is invalid');
		}
		return this.transaction(async (client) => {
			const now = await this.ownedBillingLeaseNow(client, recordId, leaseId);
			if (!now) return false;
			const nextLookupAt = plusMilliseconds(now, delay);
			const result = await client.query(
				`UPDATE job_billing_records
				 SET next_lookup_at = $3,
				     lookup_lease_id = NULL,
				     lookup_lease_expires_at = NULL
				 WHERE id = $1 AND lookup_lease_id = $2
				   AND lookup_lease_expires_at > $4
				   AND status IN ('pending', 'not_found')`,
				[recordId, leaseId, nextLookupAt, now]
			);
			return result.rowCount === 1;
		});
	}
}
