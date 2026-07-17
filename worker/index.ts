import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { logger, serializeError } from '../src/lib/server/logger';
import {
	createImageWorkerRuntime,
	installWorkerSignalHandlers
} from '../src/lib/server/worker/runtime';

export async function runImageWorkerProcess(): Promise<void> {
	if (process.versions.bun) {
		process.exitCode = 1;
		logger.error(
			{ component: 'image-worker', event: 'worker.unsupported_runtime' },
			'Image Worker requires Node.js'
		);
		return;
	}

	let runtime;
	try {
		runtime = createImageWorkerRuntime();
	} catch (error) {
		process.exitCode = 1;
		logger.error(
			{
				component: 'image-worker',
				error: serializeError(error),
				event: 'worker.configuration_failed'
			},
			'Image Worker configuration failed'
		);
		return;
	}

	const signals = installWorkerSignalHandlers(runtime);
	try {
		await runtime.start();
		logger.info(
			{ component: 'image-worker', event: 'worker.started' },
			'Image Worker started'
		);
		await runtime.done;
		if (signals.stopping) {
			await signals.done;
			return;
		}

		process.exitCode = 1;
		logger.error(
			{ component: 'image-worker', event: 'worker.stopped_unexpectedly' },
			'Image Worker stopped unexpectedly'
		);
		try {
			await runtime.stop(true);
		} catch {
			// Runtime shutdown emits only static step metadata and preserves exitCode 1.
		}
	} catch (error) {
		if (signals.stopping) {
			try {
				await signals.done;
			} catch {
				process.exitCode = 1;
			}
			return;
		}

		process.exitCode = 1;
		logger.error(
			{ component: 'image-worker', error: serializeError(error), event: 'worker.process_failed' },
			'Image Worker process failed'
		);
		try {
			await runtime.stop(true);
		} catch {
			// Runtime shutdown emits only static step metadata and preserves exitCode 1.
		}
	} finally {
		signals.dispose();
	}
}

const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : null;
if (entryPath === fileURLToPath(import.meta.url)) await runImageWorkerProcess();
