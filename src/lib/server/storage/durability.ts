import { open } from 'node:fs/promises';

const DIRECTORY_SYNC_UNSUPPORTED = new Set(['EINVAL', 'ENOSYS', 'ENOTSUP']);

function isDirectorySyncUnsupported(error: unknown): boolean {
	return (
		error instanceof Error &&
		'code' in error &&
		typeof error.code === 'string' &&
		DIRECTORY_SYNC_UNSUPPORTED.has(error.code)
	);
}

/** Persist a directory entry and ignore only platforms that explicitly lack directory fsync. */
export async function syncDirectory(
	directory: string,
	openDirectory: typeof open = open
): Promise<void> {
	let handle: Awaited<ReturnType<typeof open>> | undefined;
	try {
		handle = await openDirectory(directory, 'r');
		await handle.sync();
	} catch (error) {
		if (!isDirectorySyncUnsupported(error)) throw error;
	} finally {
		if (handle) await handle.close();
	}
}
