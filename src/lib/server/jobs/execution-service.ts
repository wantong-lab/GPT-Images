import { createHash, randomUUID } from 'node:crypto';

import type {
	ClaimedExecutionJob,
	ExecutionRepository,
	GeneratedImageSettlement,
	SettlementResult
} from './execution-repository';
import { ExecutionRepositoryError } from './execution-repository';
import {
	ImageRelayError,
	type GeneratedImageSource,
	type ImageRelayInputFile,
	type ImageRelayParameters,
	type NewApiImageClient
} from '../new-api/image-client';
import {
	NewApiWorkerTokenIpRejectedError,
	NewApiWorkerTokenRejectedError,
	NewApiWorkerUnavailableError,
	type NewApiWorkerClient
} from '../new-api/worker-client';
import type { FileStorage } from '../storage/file-store';

const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
const DEFAULT_LEASE_DURATION_MS = 120_000;
const MAX_INPUT_BYTES = 50 * 1024 * 1024;
const SAFE_RELAY_RETRY_STATUSES = new Set([429, 502, 503]);

export interface ExecutionServiceLogger {
	warn(fields: object, message: string): void;
}

type ExecutionRepositoryPort = Pick<
	ExecutionRepository,
	| 'claim'
	| 'heartbeat'
	| 'markDispatched'
	| 'retryNotForwarded'
	| 'settle'
	| 'settleNotForwarded'
	| 'startAttempt'
>;
type ImageClientPort = Pick<NewApiImageClient, 'generate' | 'materialize'>;
type WorkerClientPort = Pick<NewApiWorkerClient, 'withTokenKey'>;
type ExecutionStorage = Pick<FileStorage, 'delete' | 'openRead' | 'putImage'>;

export interface ExecutionServiceDependencies {
	imageClient: ImageClientPort;
	logger: ExecutionServiceLogger;
	repository: ExecutionRepositoryPort;
	sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
	storage: ExecutionStorage;
	workerClientFor(baseUrl: string, integrationRevision: number): WorkerClientPort;
}

export interface ImageExecutionServiceOptions {
	heartbeatIntervalMs?: number;
	leaseDurationMs?: number;
	leaseId?: () => string;
	uuid?: () => string;
}

export type ExecutionRunResult =
	| Readonly<{ kind: 'completed'; status: 'cancelled' | 'failed' | 'succeeded' | 'uncertain' }>
	| Readonly<{
			kind: 'deferred';
			reason: 'global_limit' | 'integration_unavailable' | 'paused' | 'user_limit';
	  }>
	| Readonly<{ kind: 'ignored'; status: string }>
	| Readonly<{ kind: 'outcome_unknown' | 'stale' }>;

interface ActiveAttempt {
	id: string;
	number: number;
	requestId: string;
}

interface LoadedInputs {
	files: ImageRelayInputFile[];
	wipe(): void;
}

class LeaseLostError extends Error {}
class DispatchDeferredError extends Error {
	constructor(readonly reason: 'integration_unavailable' | 'paused') {
		super(reason);
	}
}
class InputUnavailableError extends Error {}
class OutputStorageError extends Error {}

function defaultSleep(milliseconds: number, signal: AbortSignal): Promise<void> {
	if (signal.aborted) return Promise.reject(new LeaseLostError());
	return new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => {
			signal.removeEventListener('abort', abort);
			resolve();
		}, milliseconds);
		const abort = () => {
			clearTimeout(timer);
			reject(new LeaseLostError());
		};
		signal.addEventListener('abort', abort, { once: true });
	});
}

function positiveInteger(value: number | undefined, fallback: number, field: string): number {
	const selected = value ?? fallback;
	if (!Number.isSafeInteger(selected) || selected < 1_000) {
		throw new RangeError(`${field} must be at least 1000 milliseconds`);
	}
	return selected;
}

function failureMessage(
	code: string,
	httpStatus: number | null,
	requestId: string,
	status: 'failed' | 'uncertain'
): string {
	const requestReference = `请求 ID：${requestId}`;
	if (status === 'uncertain') {
		return `无法确认上游是否已完成生成，重试可能产生重复费用。${requestReference}`;
	}
	if (code === 'NEW_API_REJECTED' && httpStatus === 400) {
		return `上游拒绝了图片生成请求（HTTP 400），可能触发内容安全策略、参数校验或 API 端权限限制。请调整提示词或生成参数后重试；若上游网页可以生成而 API 调用失败，请联系上游确认服务端 API 权限。${requestReference}`;
	}
	if (code === 'NEW_API_REJECTED' && (httpStatus === 401 || httpStatus === 403)) {
		return `上游拒绝了图片生成请求（HTTP ${httpStatus}），请检查所选 API 密钥及模型权限。${requestReference}`;
	}
	if (code === 'TOKEN_REJECTED') {
		return `所选 API 密钥已失效或不可用，请重新选择密钥。${requestReference}`;
	}
	if (code === 'TOKEN_IP_NOT_ALLOWED') {
		return `所选 API 密钥的 IP 白名单不允许 Worker 访问。${requestReference}`;
	}
	return `图片生成请求未能完成。${requestReference}`;
}

function sourceMime(value: string): ImageRelayInputFile['mimeType'] {
	if (value === 'image/png' || value === 'image/jpeg' || value === 'image/webp') return value;
	throw new InputUnavailableError();
}

function bufferChunk(value: unknown): Buffer {
	if (value instanceof Uint8Array) return Buffer.from(value);
	throw new InputUnavailableError();
}

async function loadInputs(job: ClaimedExecutionJob, storage: ExecutionStorage): Promise<LoadedInputs> {
	if (job.mode === 'generation' && job.inputs.length !== 0) throw new InputUnavailableError();
	const buffers: Buffer[] = [];
	const files: ImageRelayInputFile[] = [];
	let totalBytes = 0;

	try {
		for (const input of [...job.inputs].sort((left, right) => {
			if (left.kind !== right.kind) return left.kind === 'reference' ? -1 : 1;
			return left.position - right.position;
		})) {
			const chunks: Buffer[] = [];
			let size = 0;
			const digest = createHash('sha256');
			for await (const value of await storage.openRead(input.storageKey)) {
				const chunk = bufferChunk(value);
				size += chunk.byteLength;
				totalBytes += chunk.byteLength;
				if (size > input.sizeBytes || totalBytes > MAX_INPUT_BYTES) throw new InputUnavailableError();
				digest.update(chunk);
				chunks.push(chunk);
			}
			const data = Buffer.concat(chunks, size);
			buffers.push(data);
			if (
				size !== input.sizeBytes ||
				!(input.sha256 instanceof Uint8Array) ||
				input.sha256.byteLength !== 32 ||
				!digest.digest().equals(Buffer.from(input.sha256))
			) {
				throw new InputUnavailableError();
			}
			const mimeType = sourceMime(input.mimeType);
			if (input.kind === 'mask' && mimeType !== 'image/png') throw new InputUnavailableError();
			files.push({
				kind: input.kind,
				mimeType,
				open: async () => (async function* () { yield data; })(),
				position: input.position,
				sizeBytes: input.sizeBytes
			});
		}

		const references = files.filter((file) => file.kind === 'reference');
		const masks = files.filter((file) => file.kind === 'mask');
		if (
			(job.mode === 'edit' && references.length === 0) ||
			references.length > 10 ||
			masks.length > 1 ||
			new Set(references.map((file) => file.position)).size !== references.length ||
			references.some((file, index) => file.position !== index) ||
			masks.some((file) => file.position !== 0)
		) {
			throw new InputUnavailableError();
		}
		return {
			files,
			wipe: () => buffers.forEach((buffer) => buffer.fill(0))
		};
	} catch (error) {
		buffers.forEach((buffer) => buffer.fill(0));
		throw error instanceof InputUnavailableError ? error : new InputUnavailableError();
	}
}

function outputMatchesFormat(
	extension: string,
	format: ImageRelayParameters['output_format']
): boolean {
	if (format === undefined) return true;
	if (format === 'jpeg') return extension === 'jpg' || extension === 'jpeg';
	return extension === format;
}

function sha256Bytes(value: string): Buffer {
	if (!/^[0-9a-f]{64}$/.test(value)) throw new OutputStorageError();
	return Buffer.from(value, 'hex');
}

export class ImageExecutionService {
	readonly #dependencies: ExecutionServiceDependencies;
	readonly #heartbeatIntervalMs: number;
	readonly #leaseDurationMs: number;
	readonly #leaseId: () => string;
	readonly #uuid: () => string;
	readonly #active = new Set<AbortController>();

	constructor(dependencies: ExecutionServiceDependencies, options: ImageExecutionServiceOptions = {}) {
		this.#dependencies = { ...dependencies, sleep: dependencies.sleep ?? defaultSleep };
		this.#heartbeatIntervalMs = positiveInteger(
			options.heartbeatIntervalMs,
			DEFAULT_HEARTBEAT_INTERVAL_MS,
			'heartbeatIntervalMs'
		);
		this.#leaseDurationMs = positiveInteger(
			options.leaseDurationMs,
			DEFAULT_LEASE_DURATION_MS,
			'leaseDurationMs'
		);
		if (this.#heartbeatIntervalMs * 2 >= this.#leaseDurationMs) {
			throw new RangeError('heartbeatIntervalMs must be less than half the lease duration');
		}
		this.#leaseId = options.leaseId ?? randomUUID;
		this.#uuid = options.uuid ?? randomUUID;
	}

	abortAll(): void {
		for (const controller of this.#active) controller.abort();
	}

	async execute(jobId: string): Promise<ExecutionRunResult> {
		const leaseId = this.#leaseId();
		let claim;
		try {
			claim = await this.#dependencies.repository.claim({
				jobId,
				leaseDurationMs: this.#leaseDurationMs,
				leaseId
			});
		} catch (error) {
			if (error instanceof ExecutionRepositoryError && error.code === 'COMMIT_OUTCOME_UNKNOWN') {
				return { kind: 'outcome_unknown' };
			}
			throw error;
		}
		if (claim.kind === 'missing') return { kind: 'ignored', status: 'missing' };
		if (claim.kind === 'not_queued') return { kind: 'ignored', status: claim.status };
		if (claim.kind !== 'claimed') return { kind: 'deferred', reason: claim.kind };

		const controller = new AbortController();
		this.#active.add(controller);
		let leaseLost = false;
		let heartbeatTimer: ReturnType<typeof setTimeout> | undefined;
		let heartbeat: Promise<void> | undefined;
		const scheduleHeartbeat = (): void => {
			if (controller.signal.aborted) return;
			heartbeatTimer = setTimeout(() => {
				heartbeat = (async () => {
					try {
						const renewed = await this.#dependencies.repository.heartbeat({
							jobId: claim.job.id,
							leaseDurationMs: this.#leaseDurationMs,
							leaseId
						});
						if (!renewed) {
							leaseLost = true;
							controller.abort();
						}
					} catch {
						leaseLost = true;
						controller.abort();
					} finally {
						heartbeat = undefined;
						scheduleHeartbeat();
					}
				})();
			}, this.#heartbeatIntervalMs);
		};
		scheduleHeartbeat();

		let loaded: LoadedInputs | undefined;
		try {
			loaded = await loadInputs(claim.job, this.#dependencies.storage);
			if (!claim.job.prompt) {
				return await this.#settleWithoutAttempt(claim.job, 'JOB_CONTENT_UNAVAILABLE');
			}
			return await this.#executeClaimed(claim.job, loaded.files, controller, () => leaseLost);
		} catch (error) {
			if (error instanceof InputUnavailableError) {
				return await this.#settleWithoutAttempt(claim.job, 'INPUT_UNAVAILABLE');
			}
			if (error instanceof ExecutionRepositoryError && error.code === 'COMMIT_OUTCOME_UNKNOWN') {
				return { kind: 'outcome_unknown' };
			}
			throw error;
		} finally {
			if (heartbeatTimer) clearTimeout(heartbeatTimer);
			controller.abort();
			if (heartbeat) await heartbeat;
			loaded?.wipe();
			this.#active.delete(controller);
		}
	}

	async #settleWithoutAttempt(
		job: ClaimedExecutionJob,
		code: string
	): Promise<ExecutionRunResult> {
		const result = await this.#dependencies.repository.settle({
			attempt: null,
			errorCode: code,
			errorMessage: 'The job input is no longer available.',
			images: [],
			jobId: job.id,
			leaseId: job.leaseId,
			status: 'failed'
		});
		return this.#mapSettlement(result);
	}

	async #executeClaimed(
		job: ClaimedExecutionJob,
		inputs: ImageRelayInputFile[],
		controller: AbortController,
		leaseLost: () => boolean
	): Promise<ExecutionRunResult> {
		const first = await this.#dependencies.repository.startAttempt({
			attemptId: this.#uuid(),
			availabilityEpoch: job.availabilityEpoch,
			integrationRevision: job.integrationRevision,
			jobId: job.id,
			leaseId: job.leaseId,
			requestId: `img_${this.#uuid()}`
		});
		if (first.kind === 'integration_unavailable' || first.kind === 'paused') {
			return { kind: 'deferred', reason: first.kind };
		}
		if (first.kind !== 'started') return { kind: 'stale' };
		let attempt: ActiveAttempt = {
			id: first.id,
			number: first.attemptNumber,
			requestId: first.requestId
		};

		for (;;) {
			if (controller.signal.aborted || leaseLost()) return { kind: 'stale' };
			let dispatched = false;
			const images: GeneratedImageSettlement[] = [];
			let generated;
			try {
				const workerClient = this.#dependencies.workerClientFor(
					job.newApiInternalUrl,
					job.integrationRevision
				);
				generated = await workerClient.withTokenKey(
					{
						attemptId: attempt.id,
						jobId: job.id,
						requestId: attempt.requestId,
						tokenId: job.tokenId,
						userId: job.newApiUserId
					},
					async (apiKey) =>
						this.#dependencies.imageClient.generate(
							{
								apiKey,
								attemptId: attempt.id,
								baseUrl: job.newApiInternalUrl,
								inputs,
								jobId: job.id,
								mode: job.mode,
								model: job.model,
								params: job.params as ImageRelayParameters,
								prompt: job.prompt as string,
								requestId: attempt.requestId,
								requestedOutputs: job.requestedOutputs,
								signal: controller.signal
							},
							async (source, position) => {
								const image = await this.#storeOutput(job, source, position, controller.signal);
								images.push(image);
							},
							async () => {
								if (controller.signal.aborted || leaseLost()) throw new LeaseLostError();
									const marked = await this.#dependencies.repository.markDispatched({
										attemptId: attempt.id,
									jobId: job.id,
									leaseId: job.leaseId
								});
									if (
										marked.kind === 'integration_unavailable' ||
										marked.kind === 'paused'
									) {
										throw new DispatchDeferredError(marked.kind);
									}
									if (marked.kind !== 'dispatched' || controller.signal.aborted || leaseLost()) {
										throw new LeaseLostError();
								}
								dispatched = true;
							}
						)
				);
				} catch (error) {
					if (images.length > 0) await this.#cleanupOutputs(job.id, images);
					if (error instanceof DispatchDeferredError) {
						return { kind: 'deferred', reason: error.reason };
					}
					if (error instanceof LeaseLostError || leaseLost()) return { kind: 'stale' };
				if (
					error instanceof ExecutionRepositoryError &&
					error.code === 'COMMIT_OUTCOME_UNKNOWN'
				) {
					throw error;
				}
				if (error instanceof OutputStorageError) {
					return this.#settleOutputStorageFailure(job, attempt);
				}
				if (error instanceof NewApiWorkerTokenRejectedError) {
					return this.#settleFailure(job, attempt, 'TOKEN_REJECTED', null, 'failed');
				}
				if (error instanceof NewApiWorkerTokenIpRejectedError) {
					return this.#settleFailure(job, attempt, 'TOKEN_IP_NOT_ALLOWED', null, 'failed');
				}
				if (error instanceof NewApiWorkerUnavailableError) {
					const retried = await this.#retry(job, attempt, 'TOKEN_KEY_UNAVAILABLE', null, controller.signal);
					if ('result' in retried) return retried.result;
					attempt = retried.attempt;
					continue;
				}
						if (error instanceof ImageRelayError) {
							if (
								error.kind === 'not_forwarded' &&
							error.status !== undefined &&
							SAFE_RELAY_RETRY_STATUSES.has(error.status)
						) {
							const retried = await this.#retry(job, attempt, error.code, error.status ?? null, controller.signal);
							if ('result' in retried) return retried.result;
								attempt = retried.attempt;
								continue;
							}
							if (error.kind === 'not_forwarded') {
								const settled = await this.#dependencies.repository.settleNotForwarded({
									attemptId: attempt.id,
									errorCode: error.code,
									httpStatus: error.status ?? null,
									jobId: job.id,
									leaseId: job.leaseId
								});
								return this.#mapSettlement(settled);
							}
							return this.#settleFailure(
							job,
							attempt,
							error.kind === 'uncertain' ? 'UPSTREAM_OUTCOME_UNCERTAIN' : error.code,
							error.status ?? null,
							error.kind === 'uncertain' ? 'uncertain' : 'failed'
						);
					}
					return this.#settleFailure(
						job,
						attempt,
						dispatched ? 'UPSTREAM_OUTCOME_UNCERTAIN' : 'EXECUTION_FAILED',
						null,
						dispatched ? 'uncertain' : 'failed'
					);
				}

			if (
				generated.requestId !== attempt.requestId ||
				generated.outputCount !== job.requestedOutputs ||
				images.length !== job.requestedOutputs
			) {
				await this.#cleanupOutputs(job.id, images);
				return this.#settleFailure(job, attempt, 'UPSTREAM_OUTCOME_UNCERTAIN', 200, 'uncertain');
			}
			return this.#settleStored(job, attempt, images);
		}
	}

	async #retry(
		job: ClaimedExecutionJob,
		attempt: ActiveAttempt,
		errorCode: string,
		httpStatus: number | null,
		signal: AbortSignal
	): Promise<{ attempt: ActiveAttempt } | { result: ExecutionRunResult }> {
		const result = await this.#dependencies.repository.retryNotForwarded({
			attemptId: attempt.id,
			errorCode,
			httpStatus,
			jobId: job.id,
			leaseDurationMs: this.#leaseDurationMs,
			leaseId: job.leaseId,
			nextAttempt: { attemptId: this.#uuid(), requestId: `img_${this.#uuid()}` }
		});
		if (result.kind === 'cancelled') return { result: { kind: 'completed', status: 'cancelled' } };
		if (result.kind === 'exhausted') return { result: { kind: 'completed', status: 'failed' } };
		if (result.kind === 'integration_unavailable' || result.kind === 'paused') {
			return { result: { kind: 'deferred', reason: result.kind } };
		}
		if (result.kind === 'stale') return { result: { kind: 'stale' } };
		if (result.kind !== 'retried') return { result: { kind: 'stale' } };
		await this.#dependencies.sleep!(Math.min(4_000, 500 * 2 ** (result.attempt.number - 2)), signal);
		return {
			attempt: {
				id: result.attempt.id,
				number: result.attempt.number,
				requestId: result.attempt.requestId
			}
		};
	}

	async #settleFailure(
		job: ClaimedExecutionJob,
		attempt: ActiveAttempt,
		code: string,
		httpStatus: number | null,
		status: 'failed' | 'uncertain'
	): Promise<ExecutionRunResult> {
		const result = await this.#dependencies.repository.settle({
			attempt: { errorCode: code, httpStatus, id: attempt.id, status },
			errorCode: code,
			errorMessage: failureMessage(code, httpStatus, attempt.requestId, status),
			images: [],
			jobId: job.id,
			leaseId: job.leaseId,
			status
		});
		return this.#mapSettlement(result);
	}

	async #storeOutput(
		job: ClaimedExecutionJob,
		source: GeneratedImageSource,
		position: number,
		signal: AbortSignal
	): Promise<GeneratedImageSettlement> {
		if (signal.aborted) throw new LeaseLostError();
		const id = this.#uuid();
		let bytes: Buffer | undefined;
		let storedKey: string | undefined;
		try {
			bytes = await this.#dependencies.imageClient.materialize(source, signal);
			if (signal.aborted) throw new LeaseLostError();
			const stored = await this.#dependencies.storage.putImage({
				data: bytes,
				fileId: id,
				jobId: job.id,
				kind: 'output',
				userId: job.userId
			});
			storedKey = stored.key;
			if (
				!outputMatchesFormat(
					stored.extension,
					job.params.output_format as ImageRelayParameters['output_format']
				)
			) {
				throw new OutputStorageError();
			}
			return {
				height: stored.height,
				id,
				mimeType: stored.mimeType,
				position,
				sha256: sha256Bytes(stored.sha256),
				sizeBytes: stored.sizeBytes,
				storageKey: stored.key,
				width: stored.width
			};
		} catch (error) {
			if (storedKey) {
				try {
					await this.#dependencies.storage.delete(storedKey);
				} catch {
					this.#warnOutputCleanup(job.id, id);
				}
			}
			if (error instanceof LeaseLostError || signal.aborted) throw new LeaseLostError();
			throw error instanceof OutputStorageError ? error : new OutputStorageError();
		} finally {
			bytes?.fill(0);
		}
	}

	async #settleOutputStorageFailure(
		job: ClaimedExecutionJob,
		attempt: ActiveAttempt
	): Promise<ExecutionRunResult> {
		const result = await this.#dependencies.repository.settle({
			attempt: { errorCode: null, httpStatus: 200, id: attempt.id, status: 'succeeded' },
			errorCode: 'OUTPUT_STORAGE_FAILED',
			errorMessage: 'The generated image could not be stored safely.',
			images: [],
			jobId: job.id,
			leaseId: job.leaseId,
			status: 'failed'
		});
		return this.#mapSettlement(result);
	}

	async #settleStored(
		job: ClaimedExecutionJob,
		attempt: ActiveAttempt,
		images: GeneratedImageSettlement[]
	): Promise<ExecutionRunResult> {
		let result: SettlementResult;
		try {
			result = await this.#dependencies.repository.settle({
				attempt: { errorCode: null, httpStatus: 200, id: attempt.id, status: 'succeeded' },
				errorCode: null,
				errorMessage: null,
				images,
				jobId: job.id,
				leaseId: job.leaseId,
				status: 'succeeded'
			});
		} catch (error) {
			if (error instanceof ExecutionRepositoryError && error.code === 'COMMIT_OUTCOME_UNKNOWN') {
				return { kind: 'outcome_unknown' };
			}
			await this.#cleanupOutputs(job.id, images);
			throw error;
		}

		if (result.kind === 'cancel_requested') {
			await this.#cleanupOutputs(job.id, images);
			const cancelled = await this.#dependencies.repository.settle({
				attempt: { errorCode: null, httpStatus: 200, id: attempt.id, status: 'succeeded' },
				errorCode: null,
				errorMessage: null,
				images: [],
				jobId: job.id,
				leaseId: job.leaseId,
				status: 'cancelled'
			});
			return this.#mapSettlement(cancelled);
		}
		if (
			result.kind === 'stale' ||
			(result.kind === 'already_terminal' && result.status !== 'succeeded')
		) {
			await this.#cleanupOutputs(job.id, images);
		}
		return this.#mapSettlement(result);
	}

	async #cleanupOutputs(jobId: string, images: GeneratedImageSettlement[]): Promise<void> {
		for (const image of [...images].reverse()) {
			try {
				await this.#dependencies.storage.delete(image.storageKey);
			} catch {
				this.#warnOutputCleanup(jobId, image.id);
			}
		}
	}

	#warnOutputCleanup(jobId: string, imageId: string): void {
		this.#dependencies.logger.warn(
			{ event: 'job.output_cleanup_deferred', image_id: imageId, job_id: jobId },
			'Generated image output cleanup deferred'
		);
	}

	#mapSettlement(result: SettlementResult): ExecutionRunResult {
		if (result.kind === 'stale' || result.kind === 'cancel_requested') return { kind: 'stale' };
		if (result.kind === 'deferred') return { kind: 'deferred', reason: result.reason };
		return { kind: 'completed', status: result.status };
	}
}
