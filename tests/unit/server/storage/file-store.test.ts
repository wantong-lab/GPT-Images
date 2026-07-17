import { createHash, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdtemp, mkdir, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import sharp from 'sharp';
import {
	FileStorage,
	MAX_OUTPUT_IMAGE_BYTES,
	MAX_UPLOAD_IMAGE_BYTES,
	StorageError,
	buildStorageKey,
	checkStorage,
	maximumImageBytes,
	validateImageBuffer,
	validateStorageKey
} from '$lib/server/storage';

const userId = '11111111-1111-4111-8111-111111111111';
const jobId = '22222222-2222-4222-8222-222222222222';
const fileId = '33333333-3333-4333-8333-333333333333';

const roots: string[] = [];

async function createStore(): Promise<FileStorage> {
	const root = await mkdtemp(path.join(tmpdir(), 'image-store-'));
	roots.push(root);
	return new FileStorage({ root });
}

async function readAll(stream: NodeJS.ReadableStream): Promise<Buffer> {
	const chunks: Buffer[] = [];
	for await (const chunk of stream as AsyncIterable<Buffer>) chunks.push(Buffer.from(chunk));
	return Buffer.concat(chunks);
}

function u24(value: number): Buffer {
	return Buffer.from([value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff]);
}

function webpChunk(type: string, data: Buffer): Buffer {
	const length = Buffer.alloc(4);
	length.writeUInt32LE(data.length);
	return Buffer.concat([Buffer.from(type), length, data, data.length % 2 ? Buffer.from([0]) : Buffer.alloc(0)]);
}

async function animatedWebpFixture(): Promise<Buffer> {
	const frames = await Promise.all(
		[
			{ r: 255, g: 0, b: 0 },
			{ r: 0, g: 255, b: 0 }
		].map((background) =>
			sharp({ create: { width: 2, height: 2, channels: 3, background } })
				.webp({ lossless: true })
				.toBuffer()
		)
	);
	const vp8x = Buffer.alloc(10);
	vp8x[0] = 2; // animation flag
	vp8x[4] = 1;
	vp8x[7] = 1;
	const anim = Buffer.alloc(6);
	anim.writeUInt32LE(0xffffffff, 0);
	const frameChunks = frames.map((frame) => {
		const header = Buffer.concat([u24(0), u24(0), u24(1), u24(1), u24(100), Buffer.from([0])]);
		return webpChunk('ANMF', Buffer.concat([header, frame.subarray(12)]));
	});
	const body = Buffer.concat([webpChunk('VP8X', vp8x), webpChunk('ANIM', anim), ...frameChunks]);
	const riffSize = Buffer.alloc(4);
	riffSize.writeUInt32LE(4 + body.length);
	return Buffer.concat([Buffer.from('RIFF'), riffSize, Buffer.from('WEBP'), body]);
}

afterEach(async () => {
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe('storage key validation', () => {
	it('creates a relative key only from canonical UUIDs and image extensions', () => {
		expect(buildStorageKey({ userId, jobId, fileId, extension: 'png' })).toBe(
			`users/${userId}/${jobId}/${fileId}.png`
		);
		expect(() => buildStorageKey({ userId: '../escape', jobId, fileId, extension: 'png' })).toThrowError(
			StorageError
		);
		expect(() => buildStorageKey({ userId, jobId, fileId, extension: '../png' })).toThrowError(StorageError);
	});

	it.each([
		'../secret',
		`users/${userId}/${jobId}/../../secret.png`,
		`users/${userId}//${fileId}.png`,
		`users\\${userId}\\${jobId}\\${fileId}.png`,
		'/etc/passwd',
		`C:\\secret\\${fileId}.png`,
		`users/${userId}/${jobId}/./${fileId}.png`
	])('rejects traversal or malformed key %s', (key) => {
		expect(() => validateStorageKey(key)).toThrowError(StorageError);
	});
});

describe('FileStorage', () => {
	it('provides a path-free writable volume health probe', async () => {
		const root = await mkdtemp(path.join(tmpdir(), 'image-store-health-'));
		roots.push(root);
		expect(await checkStorage(root)).toEqual({ ok: true });
		const nested = path.join(root, 'nested');
		expect(await checkStorage(nested)).toEqual({ ok: false });
		await mkdir(nested, { mode: 0o700 });
		expect(await checkStorage(nested)).toEqual({ ok: true });
		await chmod(nested, 0o755);
		expect(await checkStorage(nested)).toEqual({ ok: false });
	});

	it('initializes invalid roots lazily and rejects them through the storage API', async () => {
		const rootFile = path.join(await mkdtemp(path.join(tmpdir(), 'image-store-invalid-')), 'root-file');
		roots.push(path.dirname(rootFile));
		await writeFile(rootFile, 'not a directory');
		const store = new FileStorage({ root: rootFile });

		await expect(store.stat(`users/${userId}/${jobId}/${fileId}.png`)).rejects.toMatchObject({
			code: 'STORAGE_SYMLINK'
		});
	});

	it('retries root initialization after a temporary volume failure', async () => {
		const base = await mkdtemp(path.join(tmpdir(), 'image-store-recovery-'));
		roots.push(base);
		const root = path.join(base, 'mounted-volume');
		const store = new FileStorage({ root });
		const key = `users/${userId}/${jobId}/${fileId}.png`;

		await expect(store.stat(key)).rejects.toMatchObject({ code: 'STORAGE_IO_ERROR' });
		await mkdir(root, { mode: 0o700 });
		await expect(
			store.put({ userId, jobId, fileId, extension: 'png', data: Buffer.from('recovered') })
		).resolves.toMatchObject({ key });
	});

	it('writes atomically and returns size plus SHA-256 without a host path', async () => {
		const store = await createStore();
		const data = Buffer.from('atomic payload');
		const result = await store.put({ userId, jobId, fileId, extension: 'png', data });

		expect(result).toEqual({
			key: `users/${userId}/${jobId}/${fileId}.png`,
			sizeBytes: data.byteLength,
			sha256: createHash('sha256').update(data).digest('hex')
		});
		expect(result.key).not.toContain(store.root);
		const stats = await store.stat(result.key);
		expect(stats).toMatchObject({ key: result.key, sizeBytes: data.byteLength });
		const stream = await store.openRead(result.key);
		expect((stream as unknown as { path?: unknown }).path).toBeUndefined();
		expect(await readAll(stream)).toEqual(data);
	});

	it('lists and safely deletes abandoned no-clobber temporary links', async () => {
		const store = await createStore();
		await store.put({ userId, jobId, fileId, extension: 'png', data: Buffer.from('final') });
		const temporaryId = '44444444-4444-4444-8444-444444444444';
		const relativePath = `users/${userId}/${jobId}/.${fileId}.png.${temporaryId}.tmp`;
		await writeFile(path.join(store.root, ...relativePath.split('/')), Buffer.from('temporary'));

		const page = await store.listObjects();
		expect(page.objects).toHaveLength(1);
		expect(page.temporaryObjects).toEqual([
			expect.objectContaining({ relativePath, sizeBytes: 9 })
		]);

		await store.deleteTemporary(relativePath);
		await expect(store.deleteTemporary(relativePath)).resolves.toBeUndefined();
		expect((await store.listObjects()).temporaryObjects).toEqual([]);
		await expect(store.deleteTemporary(`users/${userId}/${jobId}/../../secret.tmp`)).rejects.toMatchObject({
			code: 'STORAGE_INVALID_KEY'
		});
	});

	it('paginates canonical and temporary objects through one bounded cursor', async () => {
		const store = await createStore();
		const secondFileId = '55555555-5555-4555-8555-555555555555';
		const temporaryId = '44444444-4444-4444-8444-444444444444';
		const temporaryPath = `users/${userId}/${jobId}/.${fileId}.png.${temporaryId}.tmp`;
		await store.put({ userId, jobId, fileId, extension: 'png', data: Buffer.from('first') });
		await store.put({
			userId,
			jobId,
			fileId: secondFileId,
			extension: 'png',
			data: Buffer.from('second')
		});
		await writeFile(path.join(store.root, ...temporaryPath.split('/')), Buffer.from('temporary'));

		const expected = [
			temporaryPath,
			`users/${userId}/${jobId}/${fileId}.png`,
			`users/${userId}/${jobId}/${secondFileId}.png`
		].sort();
		const seen: string[] = [];
		let after: string | undefined;
		do {
			const page = await store.listObjects({ after, limit: 1 });
			const current = [
				...page.objects.map((object) => object.key),
				...page.temporaryObjects.map((object) => object.relativePath)
			];
			expect(page.objects.length + page.temporaryObjects.length).toBe(1);
			expect(current).toEqual([expected[seen.length]]);
			seen.push(...current);
			expect(page.nextAfter).toBe(seen.length < expected.length ? current[0] : null);
			after = page.nextAfter ?? undefined;
		} while (after);

		expect(seen).toEqual(expected);
		expect(seen).toHaveLength(new Set(seen).size);

		const afterTemporary = await store.listObjects({ after: temporaryPath, limit: 10 });
		expect(afterTemporary.objects.map((object) => object.key)).toEqual(expected.slice(1));
		expect(afterTemporary.temporaryObjects).toEqual([]);
		expect(afterTemporary.nextAfter).toBeNull();

		const afterCanonical = await store.listObjects({ after: expected[1], limit: 10 });
		expect(afterCanonical.objects.map((object) => object.key)).toEqual(expected.slice(2));
		expect(afterCanonical.temporaryObjects).toEqual([]);
		expect(afterCanonical.nextAfter).toBeNull();

		await expect(
			store.listObjects({ after: `users/${userId}/${jobId}/../../secret.png`, limit: 1 })
		).rejects.toMatchObject({ code: 'STORAGE_INVALID_KEY' });
	});

	it('does not traverse user, job, or file prefixes before a validated cursor', async () => {
		const store = await createStore();
		const laterFileId = '55555555-5555-4555-8555-555555555555';
		const cursor = `users/${userId}/${jobId}/${fileId}.png`;
		await store.put({ userId, jobId, fileId, extension: 'png', data: Buffer.from('cursor') });
		await store.put({
			userId,
			jobId,
			fileId: laterFileId,
			extension: 'png',
			data: Buffer.from('later')
		});

		const usersRoot = path.join(store.root, 'users');
		const userRoot = path.join(usersRoot, userId);
		const jobRoot = path.join(userRoot, jobId);
		await symlink(
			store.root,
			path.join(usersRoot, '00000000-0000-4000-8000-000000000000')
		);
		await symlink(
			store.root,
			path.join(userRoot, '11111111-1111-4111-8111-111111111111')
		);
		await symlink(
			store.root,
			path.join(jobRoot, '11111111-1111-4111-8111-111111111111.png')
		);

		await expect(store.listObjects({ after: cursor, limit: 1 })).resolves.toMatchObject({
			nextAfter: null,
			objects: [{ key: `users/${userId}/${jobId}/${laterFileId}.png` }],
			temporaryObjects: []
		});
	});

	it('enforces a hard size limit even for generic streaming writes', async () => {
		const store = await createStore();
		await expect(
			store.put({
				userId,
				jobId,
				fileId,
				extension: 'png',
				data: [Buffer.from('1234'), Buffer.from('5')],
				maximumBytes: 4
			})
		).rejects.toMatchObject({ code: 'STORAGE_IMAGE_TOO_LARGE' });
		await expect(store.stat(`users/${userId}/${jobId}/${fileId}.png`)).rejects.toMatchObject({
			code: 'STORAGE_NOT_FOUND'
		});
		await expect(lstat(path.join(store.root, 'users', userId, jobId))).rejects.toMatchObject({
			code: 'ENOENT'
		});
		await expect(lstat(path.join(store.root, 'users', userId))).rejects.toMatchObject({ code: 'ENOENT' });
	});

	it('does not overwrite a key when writes race', async () => {
		const store = await createStore();
		const [first, second] = await Promise.allSettled([
			store.put({ userId, jobId, fileId, extension: 'png', data: Buffer.from('first') }),
			store.put({ userId, jobId, fileId, extension: 'png', data: Buffer.from('second') })
		]);
		const successes = [first, second].filter((item) => item.status === 'fulfilled');
		const failures = [first, second].filter((item) => item.status === 'rejected');
		expect(successes).toHaveLength(1);
		expect(failures).toHaveLength(1);
		expect((failures[0] as PromiseRejectedResult).reason).toMatchObject({ code: 'STORAGE_KEY_EXISTS' });

		const result = await store.stat(`users/${userId}/${jobId}/${fileId}.png`);
		expect(result.sizeBytes).toBeGreaterThan(0);
	});

	it('prevents no-clobber races across separate storage instances', async () => {
		const root = await mkdtemp(path.join(tmpdir(), 'image-store-shared-'));
		roots.push(root);
		const firstStore = new FileStorage({ root });
		const secondStore = new FileStorage({ root });
		const [first, second] = await Promise.allSettled([
			firstStore.put({ userId, jobId, fileId, extension: 'png', data: Buffer.from('first process') }),
			secondStore.put({ userId, jobId, fileId, extension: 'png', data: Buffer.from('second process') })
		]);
		expect([first, second].filter((item) => item.status === 'fulfilled')).toHaveLength(1);
		expect([first, second].filter((item) => item.status === 'rejected')).toHaveLength(1);
		expect([first, second].find((item) => item.status === 'rejected')).toMatchObject({
			status: 'rejected'
		});
	});

	it('rejects symlinked directory and symlinked object without following them', async () => {
		const store = await createStore();
		const outside = await mkdtemp(path.join(tmpdir(), 'image-store-outside-'));
		roots.push(outside);
		const userDirectory = path.join(store.root, 'users', userId);
		await mkdir(path.dirname(userDirectory), { recursive: true });
		await symlink(outside, userDirectory);
		await expect(
			store.put({ userId, jobId, fileId, extension: 'png', data: Buffer.from('no escape') })
		).rejects.toMatchObject({ code: 'STORAGE_SYMLINK' });

		const cleanStore = await createStore();
		const result = await cleanStore.put({ userId, jobId, fileId, extension: 'png', data: Buffer.from('safe') });
		const outsideFile = path.join(outside, 'outside.png');
		await writeFile(outsideFile, 'outside');
		const target = path.join(cleanStore.root, result.key);
		await unlink(target);
		await symlink(outsideFile, target);
		await expect(cleanStore.stat(result.key)).rejects.toMatchObject({ code: 'STORAGE_SYMLINK' });
		await expect(cleanStore.openRead(result.key)).rejects.toBeInstanceOf(StorageError);
		await expect(cleanStore.delete(result.key)).rejects.toMatchObject({ code: 'STORAGE_SYMLINK' });
		expect(await readFile(outsideFile, 'utf8')).toBe('outside');
	});

	it('rejects parent symlinks even when they point to another directory inside the storage root', async () => {
		const store = await createStore();
		const result = await store.put({ userId, jobId, fileId, extension: 'png', data: Buffer.from('safe') });
		const aliasJobId = randomUUID();
		const aliasDirectory = path.join(store.root, 'users', userId, aliasJobId);
		await symlink(path.join(store.root, 'users', userId, jobId), aliasDirectory);
		const aliasKey = `users/${userId}/${aliasJobId}/${fileId}.png`;

		await expect(store.stat(aliasKey)).rejects.toMatchObject({ code: 'STORAGE_SYMLINK' });
		await expect(store.openRead(aliasKey)).rejects.toMatchObject({ code: 'STORAGE_SYMLINK' });
		await expect(store.delete(aliasKey)).rejects.toMatchObject({ code: 'STORAGE_SYMLINK' });
		expect(await readFile(path.join(store.root, result.key), 'utf8')).toBe('safe');
	});

	it('makes deletion idempotent and maps missing reads to a stable error', async () => {
		const store = await createStore();
		const key = `users/${userId}/${jobId}/${fileId}.png`;
		await expect(store.delete(key)).resolves.toBeUndefined();
		await expect(store.openRead(key)).rejects.toMatchObject({ code: 'STORAGE_NOT_FOUND' });
	});

	it('removes canonical job and user directories only after their last object is deleted', async () => {
		const store = await createStore();
		const secondFileId = '55555555-5555-4555-8555-555555555555';
		const first = await store.put({
			data: Buffer.from('first'),
			extension: 'png',
			fileId,
			jobId,
			userId
		});
		const second = await store.put({
			data: Buffer.from('second'),
			extension: 'png',
			fileId: secondFileId,
			jobId,
			userId
		});
		const userDirectory = path.join(store.root, 'users', userId);
		const jobDirectory = path.join(userDirectory, jobId);
		await expect(store.deleteEmptyDirectory(`users/${userId}/${jobId}`)).resolves.toBe(false);

		await store.delete(first.key);
		await expect(lstat(jobDirectory)).resolves.toMatchObject({});
		await expect(lstat(userDirectory)).resolves.toMatchObject({});

		await store.delete(second.key);
		await expect(lstat(jobDirectory)).rejects.toMatchObject({ code: 'ENOENT' });
		await expect(lstat(userDirectory)).rejects.toMatchObject({ code: 'ENOENT' });
	});

	it('paginates pre-existing empty directories and removes them through the guarded API', async () => {
		const store = await createStore();
		const laterUserId = '99999999-9999-4999-8999-999999999999';
		const laterJobId = '88888888-8888-4888-8888-888888888888';
		const firstDirectory = `users/${userId}/${jobId}`;
		const laterDirectory = `users/${laterUserId}/${laterJobId}`;
		await mkdir(path.join(store.root, ...firstDirectory.split('/')), { mode: 0o700, recursive: true });
		await mkdir(path.join(store.root, ...laterDirectory.split('/')), { mode: 0o700, recursive: true });

		const firstPage = await store.listObjects({ limit: 1 });
		expect(firstPage).toMatchObject({
			emptyDirectories: [{ relativePath: firstDirectory }],
			nextAfter: firstDirectory,
			objects: [],
			temporaryObjects: []
		});
		const secondPage = await store.listObjects({ after: firstPage.nextAfter!, limit: 1 });
		expect(secondPage).toMatchObject({
			emptyDirectories: [{ relativePath: laterDirectory }],
			nextAfter: null,
			objects: [],
			temporaryObjects: []
		});

		await expect(store.deleteEmptyDirectory(firstDirectory)).resolves.toBe(true);
		await expect(store.deleteEmptyDirectory(firstDirectory)).resolves.toBe(false);
		await expect(
			store.deleteEmptyDirectory(`users/${userId}/${jobId}/../../escape`)
		).rejects.toMatchObject({ code: 'STORAGE_INVALID_KEY' });
	});
});

describe('image input validation', () => {
	it('classifies an empty upload as an invalid image rather than an oversized image', async () => {
		await expect(validateImageBuffer(new Uint8Array())).rejects.toMatchObject({
			code: 'STORAGE_INVALID_IMAGE'
		});
	});

	it('uses separate upload and generated-output byte limits', () => {
		expect(maximumImageBytes('reference')).toBe(MAX_UPLOAD_IMAGE_BYTES);
		expect(maximumImageBytes('mask')).toBe(MAX_UPLOAD_IMAGE_BYTES);
		expect(maximumImageBytes('output')).toBe(MAX_OUTPUT_IMAGE_BYTES);
		expect(MAX_OUTPUT_IMAGE_BYTES).toBeGreaterThan(MAX_UPLOAD_IMAGE_BYTES);
	});

	it('accepts a real PNG reference and mask, and rejects JPEG masks and non-images', async () => {
		const png = await sharp({
			create: { width: 2, height: 3, channels: 4, background: { r: 20, g: 40, b: 60, alpha: 1 } }
		})
			.png()
			.toBuffer();
		const jpeg = await sharp(png).jpeg().toBuffer();
		const store = await createStore();

		await expect(store.putImage({ userId, jobId, fileId, kind: 'reference', data: png })).resolves.toMatchObject({
			extension: 'png',
			mimeType: 'image/png',
			width: 2,
			height: 3
		});
		const maskId = randomUUID();
		await expect(store.putImage({ userId, jobId, fileId: maskId, kind: 'mask', data: png })).resolves.toMatchObject({
			extension: 'png'
		});
		await expect(store.putImage({ userId, jobId, fileId: randomUUID(), kind: 'mask', data: jpeg })).rejects.toMatchObject({
			code: 'STORAGE_INVALID_IMAGE'
		});
		await expect(store.putImage({ userId, jobId, fileId: randomUUID(), data: Buffer.from('<svg></svg>') })).rejects.toMatchObject({
			code: 'STORAGE_INVALID_IMAGE'
		});
	});

	it('rejects oversized files, animated formats and images above 25MP', async () => {
		const store = await createStore();
		await expect(
			store.putImage({ userId, jobId, fileId, data: new Uint8Array(10 * 1024 * 1024 + 1) })
		).rejects.toMatchObject({ code: 'STORAGE_IMAGE_TOO_LARGE' });

		const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
		await expect(store.putImage({ userId, jobId, fileId: randomUUID(), data: gif })).rejects.toMatchObject({
			code: 'STORAGE_INVALID_IMAGE'
		});
		const animatedWebp = await animatedWebpFixture();
		await expect(store.putImage({ userId, jobId, fileId: randomUUID(), data: animatedWebp })).rejects.toMatchObject({
			code: 'STORAGE_ANIMATED_IMAGE'
		});

		const huge = await sharp({
			create: { width: 5001, height: 5001, channels: 3, background: { r: 0, g: 0, b: 0 } }
		})
			.png({ compressionLevel: 9 })
			.toBuffer();
		await expect(store.putImage({ userId, jobId, fileId: randomUUID(), data: huge })).rejects.toMatchObject({
			code: 'STORAGE_IMAGE_DIMENSIONS'
		});
	});

	it('fully decodes PNG, JPEG and WebP instead of accepting truncated headers', async () => {
		const pixels = Buffer.alloc(32 * 32 * 3);
		for (let index = 0; index < pixels.length; index += 1) pixels[index] = index % 251;
		const source = sharp(pixels, { raw: { width: 32, height: 32, channels: 3 } });
		const [png, jpeg, webp] = await Promise.all([
			source.clone().png().toBuffer(),
			source.clone().jpeg().toBuffer(),
			source.clone().webp().toBuffer()
		]);
		const truncated = [
			png.subarray(0, 64),
			jpeg.subarray(0, Math.floor(jpeg.byteLength / 2)),
			webp.subarray(0, Math.floor(webp.byteLength / 2))
		];

		for (const data of truncated) {
			await expect(validateImageBuffer(data)).rejects.toMatchObject({ code: 'STORAGE_INVALID_IMAGE' });
		}
	});
});
