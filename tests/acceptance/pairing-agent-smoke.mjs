import { constants } from 'node:fs';
import { access, open } from 'node:fs/promises';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import path from 'node:path';

const baseUrl = process.env.PAIRING_AGENT_URL ?? 'http://image-pairing-agent:3100';
const webKeyFile = process.env.WEB_KEY_FILE ?? '/keys/web/image_sso_hmac';
const workerKeyFile = process.env.WORKER_KEY_FILE ?? '/keys/worker/image_worker_hmac';
const pairingKeyDirectory = process.env.PAIRING_KEY_DIR ?? '/keys/pairing';

async function readKey(file) {
	const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		const stat = await handle.stat();
		if (!stat.isFile() || stat.size !== 64 || (stat.mode & 0o022) !== 0) {
			throw new Error(`unsafe test key file: ${file}`);
		}
		const value = await handle.readFile('utf8');
		if (!/^[a-f0-9]{64}$/.test(value)) throw new Error(`invalid test key file: ${file}`);
		return value;
	} finally {
		await handle.close();
	}
}

async function post(secret, payload) {
	const body = JSON.stringify(payload);
	const timestamp = Math.floor(Date.now() / 1_000);
	const nonce = randomBytes(32).toString('base64url');
	const canonical = `POST\n/v1/pairing-bundle\n${timestamp}\n${nonce}\n${createHash('sha256').update(body).digest('hex')}`;
	const signature = createHmac('sha256', secret).update(canonical).digest('hex');
	return fetch(`${baseUrl}/v1/pairing-bundle`, {
		body,
		headers: {
			'Content-Type': 'application/json',
			'X-Image-Pairing-Nonce': nonce,
			'X-Image-Pairing-Signature': signature,
			'X-Image-Pairing-Timestamp': String(timestamp)
		},
		method: 'POST',
		redirect: 'error'
	});
}

async function expectMissing(file) {
	try {
		await access(file);
	} catch (error) {
		if (error?.code === 'ENOENT') return;
		throw error;
	}
	throw new Error(`pairing file was not sealed: ${file}`);
}

const health = await fetch(`${baseUrl}/health/live`, { redirect: 'error' });
if (health.status !== 200) throw new Error(`pairing agent health returned ${health.status}`);

const webSecret = await readKey(webKeyFile);
const workerSecret = await readKey(workerKeyFile);
if (webSecret === workerSecret) throw new Error('runtime service keys match');

const concurrent = await Promise.all([
	post(webSecret, { action: 'view', epoch: 1 }),
	post(webSecret, { action: 'view', epoch: 1 })
]);
const statuses = concurrent.map((response) => response.status).sort((left, right) => left - right);
if (statuses[0] !== 200 || statuses[1] !== 410) {
	throw new Error(`concurrent one-time view returned ${statuses.join(',')}`);
}
const viewed = concurrent.find((response) => response.status === 200);
const bundle = await viewed.json();
if (
	!bundle ||
	typeof bundle !== 'object' ||
	!/^([a-f0-9]{64})$/.test(bundle.web_service_key) ||
	!/^([a-f0-9]{64})$/.test(bundle.worker_service_key) ||
	bundle.web_service_key !== webSecret ||
	bundle.worker_service_key !== workerSecret
) {
	throw new Error('pairing agent returned an invalid bundle');
}

const replay = await post(webSecret, { action: 'view', epoch: 1 });
if (replay.status !== 410) throw new Error(`view replay returned ${replay.status}`);
const rotatedEpoch = await post(webSecret, { action: 'view', epoch: 2 });
if (rotatedEpoch.status !== 200) throw new Error(`new setup epoch returned ${rotatedEpoch.status}`);

const sealed = await post(webSecret, { action: 'seal' });
if (sealed.status !== 200) throw new Error(`pairing seal returned ${sealed.status}`);
const resealed = await post(webSecret, { action: 'seal' });
if (resealed.status !== 200) throw new Error(`idempotent pairing seal returned ${resealed.status}`);

await expectMissing(path.join(pairingKeyDirectory, 'image_sso_hmac'));
await expectMissing(path.join(pairingKeyDirectory, 'image_worker_hmac'));
await expectMissing(path.join(pairingKeyDirectory, '.viewed-epoch'));
await readKey(webKeyFile);
await readKey(workerKeyFile);

const afterSeal = await post(webSecret, { action: 'view', epoch: 3 });
if (afterSeal.status !== 503) throw new Error(`sealed bundle view returned ${afterSeal.status}`);

console.log('pairing-agent smoke: one-time view, replay rejection, epoch rotation and seal passed');
