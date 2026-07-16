import { randomBytes, randomUUID } from 'node:crypto';
import { open, lstat, realpath, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';

export type StorageHealth = { readonly ok: true } | { readonly ok: false };

async function syncDirectory(directory: string): Promise<void> {
	try {
		const handle = await open(directory, 'r');
		try {
			await handle.sync();
		} finally {
			await handle.close();
		}
	} catch {
		// Directory fsync is not supported by every filesystem. The probe file
		// itself is still fsynced before the successful health result.
	}
}

/**
 * Exercise the configured storage volume without creating a business object.
 * The result is intentionally path-free so it can be returned by readiness.
 */
export async function checkStorage(root: string): Promise<StorageHealth> {
	if (typeof root !== 'string' || root.trim().length === 0) return { ok: false };
	const resolvedRoot = path.resolve(root);
	let probePath: string | undefined;
	try {
		const rootInfo = await lstat(resolvedRoot);
		if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) return { ok: false };
		if ((rootInfo.mode & 0o077) !== 0) return { ok: false };
		await realpath(resolvedRoot);

		probePath = path.join(resolvedRoot, `.storage-health-${randomUUID()}.probe`);
		const payload = randomBytes(32);
		const handle = await open(probePath, 'wx', 0o600);
		try {
			let offset = 0;
			while (offset < payload.byteLength) {
				const { bytesWritten } = await handle.write(payload, offset, payload.byteLength - offset);
				if (bytesWritten <= 0) return { ok: false };
				offset += bytesWritten;
			}
			await handle.sync();
			const mode = (await handle.stat()).mode & 0o777;
			if ((mode & 0o077) !== 0) return { ok: false };
		} finally {
			await handle.close();
		}
		const readBack = await readFile(probePath);
		if (!readBack.equals(payload)) return { ok: false };
		await unlink(probePath);
		probePath = undefined;
		await syncDirectory(resolvedRoot);
		return { ok: true };
	} catch {
		return { ok: false };
	} finally {
		if (probePath) {
			try {
				await unlink(probePath);
			} catch {
				// Never turn a diagnostic failure into an exception or expose a path.
			}
		}
	}
}
