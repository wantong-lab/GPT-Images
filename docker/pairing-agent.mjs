import { constants } from 'node:fs';
import { open, rename, rm } from 'node:fs/promises';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';

const port = Number(process.env.PAIRING_AGENT_PORT ?? '3100');
const pairingDirectory = process.env.PAIRING_KEY_DIR ?? '/keys/pairing';
const webSecretFile = process.env.WEB_KEY_FILE ?? '/keys/web/image_sso_hmac';
const webPairingFile = path.join(pairingDirectory, 'image_sso_hmac');
const workerPairingFile = path.join(pairingDirectory, 'image_worker_hmac');
const markerFile = path.join(pairingDirectory, '.viewed-epoch');
const nonceExpiries = new Map();
let pairingOperationTail = Promise.resolve();

function serializePairingOperation(operation) {
	const result = pairingOperationTail.then(operation, operation);
	pairingOperationTail = result.then(() => undefined, () => undefined);
	return result;
}

function response(res, status, body = '') {
	res.writeHead(status, {
		'Cache-Control': 'no-store',
		'Content-Length': Buffer.byteLength(body),
		'Content-Type': 'application/json; charset=utf-8',
		'Referrer-Policy': 'no-referrer',
		'X-Content-Type-Options': 'nosniff'
	});
	res.end(body);
}

async function readSecureFile(file, { maximum = 4096, minimum = 1 } = {}) {
	let handle;
	try {
		handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
		const stat = await handle.stat();
		if (!stat.isFile() || stat.size < minimum || stat.size > maximum || (stat.mode & 0o022) !== 0) {
			throw new Error('unsafe file');
		}
		return await handle.readFile();
	} finally {
		await handle?.close().catch(() => undefined);
	}
}

async function readKey(file) {
	const buffer = await readSecureFile(file, { maximum: 64, minimum: 64 });
	try {
		const text = buffer.toString('utf8');
		if (!/^[a-f0-9]{64}$/.test(text)) throw new Error('invalid key');
		return text;
	} finally {
		buffer.fill(0);
	}
}

function canonical(timestamp, nonce, body) {
	return `POST\n/v1/pairing-bundle\n${timestamp}\n${nonce}\n${createHash('sha256').update(body).digest('hex')}`;
}

function validOpaqueNonce(value) {
	return typeof value === 'string' && /^[A-Za-z0-9_-]{43,128}$/.test(value);
}

async function authenticate(req, body) {
	const timestampText = req.headers['x-image-pairing-timestamp'];
	const nonce = req.headers['x-image-pairing-nonce'];
	const signature = req.headers['x-image-pairing-signature'];
	if (
		typeof timestampText !== 'string' ||
		typeof signature !== 'string' ||
		!validOpaqueNonce(nonce) ||
		!/^[a-f0-9]{64}$/.test(signature)
	) return false;
	const timestamp = Number(timestampText);
	const now = Math.floor(Date.now() / 1000);
	if (!Number.isSafeInteger(timestamp) || Math.abs(now - timestamp) > 30) return false;
	for (const [seen, expiry] of nonceExpiries) if (expiry <= now) nonceExpiries.delete(seen);
	if (nonceExpiries.has(nonce)) return false;

	const secret = await readKey(webSecretFile);
	try {
		const expected = Buffer.from(createHmac('sha256', secret).update(canonical(timestamp, nonce, body)).digest('hex'));
		const actual = Buffer.from(signature);
		try {
			if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return false;
		} finally {
			expected.fill(0);
			actual.fill(0);
		}
	} finally {
		Buffer.from(secret).fill(0);
	}
	nonceExpiries.set(nonce, now + 60);
	return true;
}

async function writeMarker(epoch) {
	const temporary = path.join(pairingDirectory, `.viewed-epoch-${process.pid}-${Date.now()}`);
	let handle;
	try {
		handle = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
		await handle.writeFile(`${epoch}\n`);
		await handle.sync();
	} finally {
		await handle?.close().catch(() => undefined);
	}
	await rename(temporary, markerFile);
	const directory = await open(pairingDirectory, constants.O_RDONLY);
	try { await directory.sync(); } finally { await directory.close(); }
}

async function viewedEpoch() {
	try {
		const value = await readSecureFile(markerFile, { maximum: 32, minimum: 2 });
		try {
			const parsed = Number(value.toString('utf8').trim());
			return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
		} finally { value.fill(0); }
	} catch (error) {
		if (error?.code === 'ENOENT') return null;
		throw error;
	}
}

async function viewBundle(epoch) {
	if (!Number.isSafeInteger(epoch) || epoch <= 0) return { status: 400 };
	const previous = await viewedEpoch();
	if (previous !== null && epoch <= previous) return { status: 410 };
	const web = await readKey(webPairingFile);
	const worker = await readKey(workerPairingFile);
	try {
		if (web === worker) throw new Error('pairing keys match');
		await writeMarker(epoch);
		return { body: JSON.stringify({ web_service_key: web, worker_service_key: worker }), status: 200 };
	} finally {
		Buffer.from(web).fill(0);
		Buffer.from(worker).fill(0);
	}
}

async function sealBundle() {
	const existence = await Promise.all(
		[webPairingFile, workerPairingFile].map(async (file) => {
			try { const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW); await handle.close(); return true; }
			catch (error) { if (error?.code === 'ENOENT') return false; throw error; }
		})
	);
	if (existence[0] !== existence[1]) throw new Error('incomplete pairing bundle');
	if (existence[0]) {
		await rm(webPairingFile);
		await rm(workerPairingFile);
	}
	await rm(markerFile, { force: true });
	const directory = await open(pairingDirectory, constants.O_RDONLY);
	try { await directory.sync(); } finally { await directory.close(); }
	return { body: '{}', status: 200 };
}

const server = http.createServer((req, res) => {
	void (async () => {
		if (req.method === 'GET' && req.url === '/health/live') return response(res, 200, '{}');
		if (req.method !== 'POST' || req.url !== '/v1/pairing-bundle') return response(res, 404, '{}');
		const chunks = [];
		let size = 0;
		for await (const chunk of req) {
			size += chunk.length;
			if (size > 4096) return response(res, 413, '{}');
			chunks.push(chunk);
		}
		const body = Buffer.concat(chunks, size);
		try {
			if (!(await authenticate(req, body))) return response(res, 401, '{}');
			let input;
			try { input = JSON.parse(body.toString('utf8')); } catch { return response(res, 400, '{}'); }
			if (!input || typeof input !== 'object' || Array.isArray(input)) return response(res, 400, '{}');
			const keys = Object.keys(input).sort();
			let result;
			if (keys.join(',') === 'action,epoch' && input.action === 'view') {
				result = await serializePairingOperation(() => viewBundle(input.epoch));
			} else if (keys.join(',') === 'action' && input.action === 'seal') {
				result = await serializePairingOperation(sealBundle);
			} else {
				return response(res, 400, '{}');
			}
			return response(res, result.status, result.body ?? '{}');
		} finally {
			body.fill(0);
			for (const chunk of chunks) chunk.fill(0);
		}
	})().catch(() => response(res, 503, '{}'));
});

server.headersTimeout = 5_000;
server.requestTimeout = 5_000;
server.listen(port, '0.0.0.0');
