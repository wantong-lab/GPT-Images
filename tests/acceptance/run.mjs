import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readdir, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const project = `gpt-images-acceptance-${process.pid}-${randomBytes(4).toString('hex')}`;
const composeFiles = [path.join(root, 'compose.yaml'), path.join(root, 'tests/acceptance/compose.yaml')];
const initializationTokenPattern = /(文生图平台初始化令牌[^\n]*：)([A-Za-z0-9_-]{43})(?=\r?\n|$)/g;
let acceptanceEnvironment;
let primaryFailure;
let receivedSignal;

function command(program, args, options = {}) {
	const result = spawnSync(program, args, {
		cwd: root,
		encoding: 'utf8',
		env: options.env ?? process.env,
		maxBuffer: 64 * 1024 * 1024,
		stdio: options.inherit ? 'inherit' : ['ignore', 'pipe', 'pipe']
	});
	if (result.error || result.status !== 0) {
		if (options.allowFailure) return { status: result.status ?? 1, stderr: result.stderr ?? '', stdout: result.stdout ?? '' };
		throw new Error(options.failureMessage ?? `${program} command failed`);
	}
	return { status: 0, stderr: result.stderr ?? '', stdout: result.stdout ?? '' };
}

function compose(args, options = {}) {
	const prefix = ['compose', '--project-name', project];
	for (const file of composeFiles) prefix.push('--file', file);
	return command('docker', [...prefix, ...args], {
		...options,
		env: acceptanceEnvironment
	});
}

function dockerResourceNames(resource) {
	if (resource === 'container') {
		return command('docker', [
			'ps',
			'-aq',
			'--filter',
			`label=com.docker.compose.project=${project}`
		], { allowFailure: false }).stdout.trim().split('\n').filter(Boolean);
	}
	return command('docker', [
		resource,
		'ls',
		'--filter',
		`label=com.docker.compose.project=${project}`,
		'--format',
		'{{.Name}}'
	], { allowFailure: false }).stdout.trim().split('\n').filter(Boolean);
}

function assertProjectEmpty() {
	for (const resource of ['container', 'network', 'volume']) {
		const names = dockerResourceNames(resource);
		requireCondition(names.length === 0, `Acceptance project is not empty before startup (${resource}: ${names.join(', ')})`);
	}
}

function phase(message) {
	process.stdout.write(`acceptance: ${message}\n`);
}

function requireCondition(condition, message) {
	if (!condition) throw new Error(message);
}

async function availablePort() {
	const server = net.createServer();
	await new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', resolve);
	});
	const address = server.address();
	const port = typeof address === 'object' && address ? address.port : 0;
	await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
	if (!Number.isSafeInteger(port) || port < 1) throw new Error('Unable to allocate acceptance port');
	return port;
}

async function waitForHttp(url, expectedStatus, timeoutMs = 180_000) {
	const deadline = Date.now() + timeoutMs;
	let lastStatus = 0;
	while (Date.now() < deadline) {
		if (receivedSignal) throw new Error(`Acceptance interrupted by ${receivedSignal}`);
		try {
			const response = await fetch(url, { cache: 'no-store', redirect: 'manual' });
			lastStatus = response.status;
			await response.body?.cancel();
			if (response.status === expectedStatus) return;
		} catch {
			lastStatus = 0;
		}
		await new Promise((resolve) => setTimeout(resolve, 500));
	}
	throw new Error(`HTTP acceptance probe did not reach ${expectedStatus}; last status ${lastStatus}`);
}

function serviceList(profile) {
	const args = profile ? ['--profile', profile, 'config', '--services'] : ['config', '--services'];
	return compose(args).stdout.trim().split('\n').filter(Boolean);
}

function databaseScalar(sql) {
	return compose([
		'exec',
		'-T',
		'image-postgres',
		'sh',
		'-ceu',
		`psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc '${sql}'`
	]).stdout.trim();
}

function redactEvidence(value) {
	return value
		.replace(initializationTokenPattern, '$1[REDACTED]')
		.replace(/(\/recovery#token=)[A-Za-z0-9_-]{43,256}/g, '$1[REDACTED]')
		.replace(/postgres:\/\/[^\s@]+@/g, 'postgres://[REDACTED]@')
		.replace(/\b[a-f0-9]{64}\b/g, '[REDACTED_HEX_64]');
}

function assertNoRecoveryLogs(logs, context) {
	const forbidden = [
		'/recovery#token=',
		'已签发一次性 New API 地址恢复凭据',
		'恢复凭据有效期至：'
	];
	for (const marker of forbidden) {
		requireCondition(!logs.includes(marker), `${context} contains a recovery credential marker: ${marker}`);
	}
}

async function preserveFailureEvidence(error) {
	const directory = await mkdtemp(path.join(tmpdir(), `${project}-`));
	const logs = compose(['logs', '--no-color'], { allowFailure: true });
	const status = compose(['ps', '--all'], { allowFailure: true });
	await writeFile(
		path.join(directory, 'failure.txt'),
		redactEvidence(
			`error=${error instanceof Error ? error.message : 'unknown'}\n\n${status.stdout}\n\n${logs.stdout}\n${logs.stderr}`
		),
		{ encoding: 'utf8', mode: 0o600 }
	);
	process.stderr.write(`acceptance: redacted failure evidence: ${directory}\n`);
}

function inspectProjectContainers() {
	const ids = command('docker', [
		'ps',
		'-aq',
		'--filter',
		`label=com.docker.compose.project=${project}`
	]).stdout.trim().split('\n').filter(Boolean);
	if (ids.length === 0) return [];
	return JSON.parse(command('docker', ['inspect', ...ids]).stdout);
}

function inspectNamedVolumes() {
	const names = dockerResourceNames('volume');
	return names.map((name) => JSON.parse(command('docker', ['volume', 'inspect', name]).stdout)[0]);
}

function inspectProjectNetworks() {
	const names = dockerResourceNames('network');
	return names.map((name) => JSON.parse(command('docker', ['network', 'inspect', name]).stdout)[0]);
}

function verifyResourceIsolation() {
	const containers = inspectProjectContainers();
	const byService = new Map(
		containers.map((container) => [container.Config?.Labels?.['com.docker.compose.service'], container])
	);
	const expected = [
		'image-postgres',
		'image-redis',
		'image-migrate',
		'image-storage-init',
		'image-key-init',
		'image-pairing-agent',
		'image-web',
		'image-worker'
	];
	for (const service of expected) requireCondition(byService.has(service), `Missing Compose service container: ${service}`);
	requireCondition(!byService.has('image-recovery'), 'Recovery service exists in the default project');

	const privateNetwork = inspectProjectNetworks().find(
		(network) => network.Labels?.['com.docker.compose.network'] === 'image-private'
	);
	const egressNetwork = inspectProjectNetworks().find(
		(network) => network.Labels?.['com.docker.compose.network'] === 'image-egress'
	);
	requireCondition(privateNetwork?.Internal === true, 'image-private is not an internal network');
	requireCondition(egressNetwork && egressNetwork.Internal !== true, 'image-egress is unexpectedly internal');
	const privateName = privateNetwork.Name;
	const egressName = egressNetwork.Name;

	const networkExpectations = {
		'image-postgres': [privateName],
		'image-redis': [privateName],
		'image-migrate': [privateName],
		'image-storage-init': [privateName],
		'image-pairing-agent': [privateName],
		'image-web': [privateName, egressName],
		'image-worker': [privateName, egressName]
	};
	for (const [service, expectedNetworks] of Object.entries(networkExpectations)) {
		const actual = Object.keys(byService.get(service).NetworkSettings?.Networks ?? {}).sort();
		requireCondition(
			JSON.stringify(actual) === JSON.stringify([...expectedNetworks].sort()),
			`${service} network membership is ${actual.join(', ')}, expected ${expectedNetworks.join(', ')}`
		);
	}
	const keyInit = byService.get('image-key-init');
	const keyInitNetworks = Object.keys(keyInit.NetworkSettings?.Networks ?? {});
		requireCondition(
			keyInit.HostConfig?.NetworkMode === 'none' && keyInitNetworks.every((name) => name === 'none'),
			'image-key-init unexpectedly has a non-isolated network'
		);
	const webEnvironment = new Set(byService.get('image-web').Config?.Env ?? []);
	requireCondition(
		webEnvironment.has('BODY_SIZE_LIMIT=53M'),
		'image-web does not expose the 53 MiB adapter request guard'
	);

	const volumes = inspectNamedVolumes();
	const expectedVolumeLabels = new Set([
		'image-postgres-data',
		'image-redis-data',
		'image-files',
		'image-service-key-web',
		'image-service-key-worker',
		'image-service-key-pairing'
	]);
	const actualVolumeLabels = new Set(volumes.map((volume) => volume.Labels?.['com.docker.compose.volume']));
	requireCondition(
		actualVolumeLabels.size === expectedVolumeLabels.size &&
		[...expectedVolumeLabels].every((label) => actualVolumeLabels.has(label)),
		'Acceptance volume set is incomplete or contains an unexpected volume'
	);
	for (const volume of volumes) {
		requireCondition(volume.Labels?.['com.docker.compose.project'] === project, `Volume escaped project label: ${volume.Name}`);
	}

	const mountLabels = (service) =>
		new Set(
			(byService.get(service).Mounts ?? [])
				.filter((mount) => mount.Type === 'volume')
				.map((mount) => mount.Name)
		);
	const expectedMounts = {
		'image-postgres': ['image-postgres-data'],
		'image-redis': ['image-redis-data'],
		'image-storage-init': ['image-files'],
		'image-pairing-agent': ['image-service-key-web', 'image-service-key-pairing'],
		'image-web': ['image-files', 'image-service-key-web'],
		'image-worker': ['image-files', 'image-service-key-worker']
	};
	for (const [service, labels] of Object.entries(expectedMounts)) {
		const actual = mountLabels(service);
		const matching = [...actual].filter((name) => name.startsWith(`${project}_`));
		requireCondition(
			matching.length === labels.length && labels.every((label) => matching.includes(`${project}_${label}`)),
			`${service} volume mounts are not project-scoped as expected`
		);
	}
}

async function verifyStandaloneDeployment(port) {
	phase('validating default and recovery profiles');
	compose(['config', '--quiet']);
	const defaultServices = serviceList();
	requireCondition(!defaultServices.includes('image-recovery'), 'Default profile includes image-recovery');
	requireCondition(!defaultServices.includes('acceptance-pairing-smoke'), 'Default profile includes acceptance tooling');
	requireCondition(serviceList('recovery').includes('image-recovery'), 'Recovery profile is missing image-recovery');
	requireCondition(serviceList('acceptance').includes('acceptance-pairing-smoke'), 'Acceptance profile is incomplete');

	phase('building images and starting an empty-volume project');
	assertProjectEmpty();
	compose(['up', '--detach', '--build'], {
		failureMessage: 'Acceptance Compose build or startup failed',
		inherit: true
	});
	await waitForHttp(`http://127.0.0.1:${port}/health/live`, 200);
	await waitForHttp(`http://127.0.0.1:${port}/health/ready`, 200);
	await waitForHttp(`http://127.0.0.1:${port}/api/v1/integration/bootstrap-status`, 200);

	phase('checking migrations, startup credential and default recovery isolation');
	const migrationFiles = (await readdir(path.join(root, 'migrations'))).filter((name) => /^\d{4}_.+\.sql$/.test(name));
	requireCondition(databaseScalar('SELECT count(*) FROM schema_migrations') === String(migrationFiles.length), 'Migration history is incomplete');
	requireCondition(databaseScalar('SELECT count(*) FROM recovery_credentials') === '0', 'Default startup issued a recovery credential');
	const initialLogs = compose(['logs', '--no-color', 'image-web']).stdout;
	const initialTokens = [...initialLogs.matchAll(initializationTokenPattern)].map((match) => match[2]);
	requireCondition(initialTokens.length === 1, 'Initial image-web startup did not emit exactly one credential');
	assertNoRecoveryLogs(initialLogs, 'Initial image-web logs');

	phase('verifying service, network and volume boundaries');
	const runningServices = compose(['ps', '--status', 'running', '--services']).stdout.trim().split('\n');
	for (const service of ['image-postgres', 'image-redis', 'image-web', 'image-worker', 'image-pairing-agent']) {
		requireCondition(runningServices.includes(service), `${service} is not running`);
	}
	const createdServices = compose(['ps', '--all', '--services']).stdout.trim().split('\n');
	requireCondition(!createdServices.includes('image-recovery'), 'Normal startup created image-recovery');
	const volumes = dockerResourceNames('volume');
	requireCondition(volumes.length === 6, `Expected 6 isolated volumes, found ${volumes.length}`);
	requireCondition(volumes.every((name) => name.startsWith(`${project}_`)), 'Acceptance volumes escaped the project namespace');
	const networks = dockerResourceNames('network');
	requireCondition(networks.length === 2, `Expected 2 isolated networks, found ${networks.length}`);
	requireCondition(networks.every((name) => name.startsWith(`${project}_`)), 'Acceptance networks escaped the project namespace');
	verifyResourceIsolation();
	compose(['exec', '-T', 'image-web', 'sh', '-ceu', 'test -r /run/image-keys/web/image_sso_hmac && test ! -e /run/image-keys/worker']);
	compose(['exec', '-T', 'image-worker', 'sh', '-ceu', 'test -r /run/image-keys/worker/image_worker_hmac && test ! -e /run/image-keys/web']);

	phase('checking pre-commit image-web restart credential rotation');
	compose(['restart', 'image-web']);
	await waitForHttp(`http://127.0.0.1:${port}/health/live`, 200);
	const restartedLogs = compose(['logs', '--no-color', 'image-web']).stdout;
	const restartedTokens = [...restartedLogs.matchAll(initializationTokenPattern)].map((match) => match[2]);
	requireCondition(restartedTokens.length === 2, 'Restart did not produce exactly one replacement credential');
	requireCondition(new Set(restartedTokens).size === 2, 'Restart reused the initialization credential');
	requireCondition(
		databaseScalar("SELECT count(*) FROM initialization_credentials WHERE consumed_at IS NULL AND revoked_at IS NULL") === '1',
		'Credential rotation left more than one live initialization credential'
	);
	requireCondition(databaseScalar('SELECT max(epoch) FROM initialization_credentials') === '2', 'Initialization epoch did not advance');
	requireCondition(databaseScalar('SELECT count(*) FROM recovery_credentials') === '0', 'Restart issued a recovery credential');
	assertNoRecoveryLogs(restartedLogs, 'Restarted image-web logs');
	assertNoRecoveryLogs(compose(['logs', '--no-color']).stdout, 'Default Compose logs');

	phase('running one-time pairing bundle and seal smoke');
	compose(['--profile', 'acceptance', 'run', '--rm', '--no-deps', 'acceptance-pairing-smoke'], {
		failureMessage: 'Pairing agent acceptance smoke failed',
		inherit: true
	});
}

const port = await availablePort();
acceptanceEnvironment = {
	...process.env,
	COMPOSE_PROGRESS: 'plain',
	COMPOSE_PROFILES: '',
	IMAGE_BIND_ADDRESS: '127.0.0.1',
	IMAGE_POSTGRES_DB: 'image_platform',
	IMAGE_POSTGRES_USER: 'image_app',
	IMAGE_PORT: String(port),
	IMAGE_POSTGRES_PASSWORD: randomBytes(24).toString('hex'),
	IMAGE_PUBLIC_ORIGIN: 'https://images.acceptance.invalid'
};

for (const signal of ['SIGINT', 'SIGTERM']) {
	process.once(signal, () => {
		receivedSignal = signal;
	});
}

try {
	await verifyStandaloneDeployment(port);
	if (receivedSignal) throw new Error(`Acceptance interrupted by ${receivedSignal}`);
	phase('standalone deployment acceptance passed');
} catch (error) {
	primaryFailure = error;
	await preserveFailureEvidence(error).catch(() => undefined);
	process.stderr.write(`acceptance: ${error instanceof Error ? error.message : 'unknown failure'}\n`);
} finally {
	phase('removing only the acceptance Compose project');
	const cleanup = compose(['down', '--volumes', '--remove-orphans', '--timeout', '10'], {
		allowFailure: true,
		inherit: true
	});
	if (cleanup.status !== 0 && !primaryFailure) primaryFailure = new Error('Acceptance project cleanup failed');
	if (cleanup.status === 0) {
		for (const resource of ['container', 'network', 'volume']) {
			const remaining = dockerResourceNames(resource);
			if (remaining.length !== 0 && !primaryFailure) {
				primaryFailure = new Error(`Acceptance cleanup left project ${resource}: ${remaining.join(', ')}`);
			}
		}
	}
}

if (primaryFailure) process.exitCode = 1;
