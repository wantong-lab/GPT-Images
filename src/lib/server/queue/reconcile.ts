import type { Pool } from 'pg';

import { listQueuedImageJobs, type QueuedImageJobCursor } from '../db/jobs';
import { enqueueImageGenerationJob, type ImageGenerationQueue } from './queue';

export interface QueueReconciliationResult {
	examined: number;
	existing: number;
	reenqueued: number;
	removedTerminal: number;
}

const TERMINAL_STATES = new Set(['completed', 'failed']);

/**
 * Restore PostgreSQL-authoritative queued jobs after Redis loss.
 * Terminal BullMQ records are stale when PostgreSQL still says queued, so they
 * are removed before reusing the database job UUID as the BullMQ job ID.
 */
export async function reconcileQueuedImageJobs(
	database: Pool,
	queue: ImageGenerationQueue,
	limit = 100
): Promise<QueueReconciliationResult> {
	let examined = 0;
	let existing = 0;
	let reenqueued = 0;
	let removedTerminal = 0;
	let cursor: QueuedImageJobCursor | undefined;

	for (;;) {
		const rows = await listQueuedImageJobs(database, limit, cursor);
		if (rows.length === 0) break;
		examined += rows.length;

		for (const { id: jobId } of rows) {
			const job = await queue.getJob(jobId);
			if (!job) {
				await enqueueImageGenerationJob(queue, jobId);
				reenqueued += 1;
				continue;
			}

			const state = await job.getState();
			if (TERMINAL_STATES.has(state) || state === 'unknown') {
				await job.remove();
				if (TERMINAL_STATES.has(state)) removedTerminal += 1;
				await enqueueImageGenerationJob(queue, jobId);
				reenqueued += 1;
				continue;
			}

			existing += 1;
		}

		const last = rows.at(-1);
		if (!last || rows.length < limit) break;
		if (cursor && last.id === cursor.id && last.createdAt.getTime() === cursor.createdAt.getTime()) {
			throw new Error('Queued job pagination did not advance');
		}
		cursor = last;
	}

	return { examined, existing, reenqueued, removedTerminal };
}
