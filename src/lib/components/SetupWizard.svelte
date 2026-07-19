<script lang="ts">
	import { onDestroy } from 'svelte';
	import { CircleCheck, Copy, Eye, KeyRound, LoaderCircle, PlugZap, Save } from '@lucide/svelte';

	const PROMOTION_RETRY_DELAY_MS = 3_000;
	const PROMOTION_WAIT_WINDOW_MS = 9 * 60_000;
	const MAX_FAILED_PROBE_RETRIES = 3;

	interface SetupState {
		address_draft: {
			new_api_public_url: string;
			new_api_web_url: string;
			new_api_worker_url: string;
			version: number;
		} | null;
		candidate_phase: string;
		setup_open: boolean;
	}

	interface PromotionProgress {
		phase:
			| 'acked'
			| 'awaiting_ack'
			| 'commit_decided'
			| 'committed'
			| 'committing'
			| 'draft'
			| 'expired'
			| 'failed'
			| 'none'
			| 'prepared'
			| 'probing'
			| 'waiting';
		probes?: Record<'public' | 'web' | 'worker', string>;
		promotionId?: string;
		promotion_id?: string;
		revision?: number;
	}

	let token = '';
	let csrfToken = '';
	let authenticated = false;
	let busy = false;
	let message = '';
	let candidateVersion = 0;
	let publicUrl = '';
	let webUrl = '';
	let workerUrl = '';
	let webServiceKey = '';
	let workerServiceKey = '';
	let promotionId = '';
	let promotionPhase: PromotionProgress['phase'] | '' = '';
	let probeSummary = '';
	let pollTimer: ReturnType<typeof setTimeout> | undefined;
	let promotionWaitDeadline = 0;
	let failedProbeRetries = 0;
	let promotionLoopGeneration = 0;
	let promotionRequest: AbortController | undefined;
	let destroyed = false;

	onDestroy(() => {
		destroyed = true;
		promotionLoopGeneration += 1;
		promotionRequest?.abort();
		if (pollTimer) clearTimeout(pollTimer);
	});

	async function readMessage(response: Response): Promise<string> {
		try {
			const body = (await response.json()) as { error?: { message?: string } };
			return body.error?.message ?? '请求失败，请稍后重试。';
		} catch {
			return '请求失败，请稍后重试。';
		}
	}

	async function loadState(): Promise<void> {
		const response = await fetch('/api/v1/setup/state', { cache: 'no-store' });
		if (!response.ok) throw new Error(await readMessage(response));
		const state = (await response.json()) as SetupState;
		promotionPhase = state.candidate_phase === 'none' ? '' : (state.candidate_phase as PromotionProgress['phase']);
		if (state.address_draft) {
			candidateVersion = state.address_draft.version;
			publicUrl = state.address_draft.new_api_public_url;
			webUrl = state.address_draft.new_api_web_url;
			workerUrl = state.address_draft.new_api_worker_url;
		}
	}

	function applyProgress(progress: PromotionProgress): void {
		promotionId = progress.promotion_id ?? progress.promotionId ?? promotionId;
		promotionPhase = progress.phase;
		probeSummary = progress.probes
			? (['public', 'web', 'worker'] as const)
					.map((kind) => `${kind.toUpperCase()}: ${progress.probes?.[kind] ?? 'pending'}`)
					.join(' / ')
			: '';
	}

	function hasFailedProbe(progress: PromotionProgress): boolean {
		return Boolean(progress.probes && Object.values(progress.probes).includes('failed'));
	}

	function loopIsActive(generation: number): boolean {
		return !destroyed && generation === promotionLoopGeneration;
	}

	function clearPollTimer(): void {
		if (pollTimer) clearTimeout(pollTimer);
		pollTimer = undefined;
	}

	function schedulePromotionTimer(
		generation: number,
		callback: () => void,
		delayMs: number
	): void {
		if (!loopIsActive(generation)) return;
		clearPollTimer();
		pollTimer = setTimeout(() => {
			pollTimer = undefined;
			if (loopIsActive(generation)) callback();
		}, delayMs);
	}

	function beginPromotionLoop(): number {
		promotionLoopGeneration += 1;
		promotionRequest?.abort();
		promotionRequest = undefined;
		clearPollTimer();
		return promotionLoopGeneration;
	}

	function schedulePromotionStart(generation: number): void {
		if (Date.now() >= promotionWaitDeadline) {
			message = '等待 New API 超时，请在 New API 中重新保存配置后再试。';
			return;
		}
		schedulePromotionTimer(
			generation,
			() => void startPromotion(false, generation),
			PROMOTION_RETRY_DELAY_MS
		);
	}

	function retryFailedProbes(progress: PromotionProgress, generation: number): boolean {
		if (!hasFailedProbe(progress)) return false;
		if (failedProbeRetries >= MAX_FAILED_PROBE_RETRIES) {
			message = '连接验证未通过，请检查地址后重试。';
			return true;
		}
		failedProbeRetries += 1;
		message = 'New API 已收到候选，正在重试连接验证。';
		schedulePromotionStart(generation);
		return true;
	}

	async function pollPromotion(generation: number): Promise<void> {
		if (!loopIsActive(generation) || !promotionId) return;
		const controller = new AbortController();
		promotionRequest = controller;
		try {
			const response = await fetch(`/api/v1/setup/promotions/${encodeURIComponent(promotionId)}`, {
				cache: 'no-store',
				signal: controller.signal
			});
			if (!loopIsActive(generation)) return;
			if (response.status === 410) {
				window.location.reload();
				return;
			}
			if (!response.ok) throw new Error(await readMessage(response));
			const progress = (await response.json()) as PromotionProgress;
			if (!loopIsActive(generation)) return;
			applyProgress(progress);
			if (progress.phase === 'acked') {
				message = 'New API 连接已启用。';
				schedulePromotionTimer(generation, () => window.location.reload(), 600);
				return;
			}
			if (progress.phase === 'expired' || progress.phase === 'failed') {
				message = '连接验证未通过，请检查地址后重试。';
				return;
			}
			if (retryFailedProbes(progress, generation)) return;
			schedulePromotionTimer(generation, () => void pollPromotion(generation), 1_500);
		} catch (error) {
			if (loopIsActive(generation) && !controller.signal.aborted) {
				message = error instanceof Error ? error.message : '连接状态读取失败。';
			}
		} finally {
			if (promotionRequest === controller) promotionRequest = undefined;
		}
	}

	async function startPromotion(manual: boolean, existingGeneration?: number): Promise<void> {
		if (!csrfToken || candidateVersion < 1) return;
		if (busy) {
			if (!manual && existingGeneration !== undefined) schedulePromotionStart(existingGeneration);
			return;
		}
		const generation = manual ? beginPromotionLoop() : existingGeneration;
		if (generation === undefined || !loopIsActive(generation)) return;
		if (manual) {
			promotionWaitDeadline = Date.now() + PROMOTION_WAIT_WINDOW_MS;
			failedProbeRetries = 0;
		}
		busy = true;
		message = '';
		clearPollTimer();
		const controller = new AbortController();
		promotionRequest = controller;
		try {
			const response = await fetch('/api/v1/setup/promotions', {
				headers: { 'X-CSRF-Token': csrfToken },
				method: 'POST',
				signal: controller.signal
			});
			if (!loopIsActive(generation)) return;
			if (response.status === 410) {
				window.location.reload();
				return;
			}
			if (!response.ok) throw new Error(await readMessage(response));
			const progress = (await response.json()) as PromotionProgress;
			if (!loopIsActive(generation)) return;
			applyProgress(progress);
			if (progress.phase === 'waiting') {
				message = '等待 New API 提交配对候选。';
				schedulePromotionStart(generation);
			} else if (progress.phase === 'acked') {
				message = 'New API 连接已启用。';
				schedulePromotionTimer(generation, () => window.location.reload(), 600);
			} else if (progress.phase === 'expired' || progress.phase === 'failed') {
				message = '连接验证未通过，请检查地址后重试。';
			} else if (retryFailedProbes(progress, generation)) {
				return;
			} else if (promotionId) {
				message = '正在验证 New API 连接。';
				schedulePromotionTimer(generation, () => void pollPromotion(generation), 1_000);
			}
		} catch (error) {
			if (loopIsActive(generation) && !controller.signal.aborted) {
				message = error instanceof Error ? error.message : '连接验证失败。';
			}
		} finally {
			if (promotionRequest === controller) promotionRequest = undefined;
			if (loopIsActive(generation)) busy = false;
		}
	}

	async function authenticate(): Promise<void> {
		if (!token || busy) return;
		busy = true;
		message = '';
		try {
			const response = await fetch('/api/v1/setup/session', {
				body: JSON.stringify({ token }),
				headers: { 'Content-Type': 'application/json' },
				method: 'POST'
			});
			token = '';
			if (!response.ok) throw new Error(await readMessage(response));
			const body = (await response.json()) as { csrf_token: string };
			csrfToken = body.csrf_token;
			authenticated = true;
			await loadState();
		} catch (error) {
			message = error instanceof Error ? error.message : '初始化登录失败。';
		} finally {
			busy = false;
		}
	}

	async function saveAddresses(): Promise<void> {
		if (!csrfToken || busy) return;
		busy = true;
		message = '';
		try {
			const response = await fetch('/api/v1/setup/addresses', {
				body: JSON.stringify({
					expected_candidate_version: candidateVersion,
					new_api_public_url: publicUrl,
					new_api_web_url: webUrl,
					new_api_worker_url: workerUrl
				}),
				headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
				method: 'PUT'
			});
			if (!response.ok) throw new Error(await readMessage(response));
			const body = (await response.json()) as { candidate_version: number };
			candidateVersion = body.candidate_version;
			message = '地址草稿已保存。';
		} catch (error) {
			message = error instanceof Error ? error.message : '地址保存失败。';
		} finally {
			busy = false;
		}
	}

	async function viewPairingBundle(): Promise<void> {
		if (!csrfToken || busy || webServiceKey || workerServiceKey) return;
		busy = true;
		message = '';
		try {
			const response = await fetch('/api/v1/setup/pairing-bundle/view', {
				headers: { 'X-CSRF-Token': csrfToken },
				method: 'POST'
			});
			if (!response.ok) throw new Error(await readMessage(response));
			const body = (await response.json()) as {
				web_service_key: string;
				worker_service_key: string;
			};
			webServiceKey = body.web_service_key;
			workerServiceKey = body.worker_service_key;
			message = '服务密钥已显示一次。';
		} catch (error) {
			message = error instanceof Error ? error.message : '服务密钥读取失败。';
		} finally {
			busy = false;
		}
	}

	async function copyValue(value: string): Promise<void> {
		try {
			await navigator.clipboard.writeText(value);
			message = '已复制。';
		} catch {
			message = '复制失败。';
		}
	}
</script>

<section class="setup-shell" aria-labelledby="setup-title">
	<div class="setup-heading">
		<div class="setup-icon"><KeyRound aria-hidden="true" size={20} /></div>
		<div>
			<p>首次配置</p>
			<h1 id="setup-title">连接 New API</h1>
		</div>
	</div>

	{#if !authenticated}
		<form onsubmit={(event) => { event.preventDefault(); void authenticate(); }} class="setup-form">
			<label for="setup-token">初始化令牌</label>
			<input
				id="setup-token"
				autocomplete="off"
				bind:value={token}
				maxlength="256"
				required
				type="password"
			/>
			<button disabled={busy || !token} type="submit">
				<KeyRound aria-hidden="true" size={17} />
				<span>{busy ? '验证中' : '进入配置'}</span>
			</button>
		</form>
	{:else}
		<form onsubmit={(event) => { event.preventDefault(); void saveAddresses(); }} class="setup-form">
			<label for="new-api-public">New API 公网地址</label>
			<input id="new-api-public" bind:value={publicUrl} placeholder="https://api.example.com" required type="url" />

			<label for="new-api-web">New API Web 服务地址</label>
			<input id="new-api-web" bind:value={webUrl} placeholder="http://172.18.0.2:3000" required type="url" />

			<label for="new-api-worker">New API Worker 服务地址</label>
			<input id="new-api-worker" bind:value={workerUrl} placeholder="http://172.18.0.2:3000" required type="url" />

			<button disabled={busy} type="submit">
				<Save aria-hidden="true" size={17} />
				<span>{busy ? '保存中' : '保存地址'}</span>
			</button>
			<button class="secondary" disabled={busy || Boolean(webServiceKey)} onclick={viewPairingBundle} type="button">
				<Eye aria-hidden="true" size={17} />
				<span>查看服务密钥</span>
			</button>
			<button class="secondary" disabled={busy || candidateVersion < 1} onclick={() => void startPromotion(true)} type="button">
				{#if busy && promotionPhase}<LoaderCircle class="spin" aria-hidden="true" size={17} />{:else}<PlugZap aria-hidden="true" size={17} />{/if}
				<span>验证并启用</span>
			</button>
		</form>

		{#if webServiceKey && workerServiceKey}
			<div class="key-bundle">
				<label for="web-service-key">Web 服务密钥</label>
				<div><input id="web-service-key" readonly value={webServiceKey} /><button aria-label="复制 Web 服务密钥" onclick={() => copyValue(webServiceKey)} title="复制" type="button"><Copy aria-hidden="true" size={16} /></button></div>
				<label for="worker-service-key">Worker 服务密钥</label>
				<div><input id="worker-service-key" readonly value={workerServiceKey} /><button aria-label="复制 Worker 服务密钥" onclick={() => copyValue(workerServiceKey)} title="复制" type="button"><Copy aria-hidden="true" size={16} /></button></div>
			</div>
		{/if}

		{#if promotionPhase}
			<div class="promotion-status" role="status">
				{#if promotionPhase === 'acked'}<CircleCheck aria-hidden="true" size={17} />{:else}<LoaderCircle class={promotionPhase !== 'failed' && promotionPhase !== 'expired' ? 'spin' : ''} aria-hidden="true" size={17} />{/if}
				<div><strong>{promotionPhase}</strong>{#if probeSummary}<span>{probeSummary}</span>{/if}</div>
			</div>
		{/if}
	{/if}

	{#if message}<p class="setup-message" role="status">{message}</p>{/if}
</section>

<style>
	.setup-shell {
		width: min(100%, 680px);
		margin: clamp(2rem, 8vh, 6rem) auto;
		padding: 1.5rem;
		border: 1px solid var(--border-color, #d9dde5);
		border-radius: 8px;
		background: var(--surface-color, #fff);
	}
	.setup-heading { display: flex; align-items: center; gap: 0.9rem; margin-bottom: 1.5rem; }
	.setup-heading p { margin: 0 0 0.2rem; color: #687080; font-size: 0.78rem; }
	.setup-heading h1 { margin: 0; font-size: 1.35rem; letter-spacing: 0; }
	.setup-icon { display: grid; width: 2.5rem; height: 2.5rem; place-items: center; border-radius: 6px; background: #eef2f7; color: #2e5c87; }
	.setup-form { display: grid; gap: 0.7rem; }
	.setup-form label { margin-top: 0.35rem; color: #343b48; font-size: 0.86rem; font-weight: 600; }
	.setup-form input { width: 100%; min-height: 2.7rem; padding: 0.65rem 0.75rem; border: 1px solid #cbd1da; border-radius: 6px; background: #fff; color: #1d2430; font: inherit; }
	.setup-form input:focus { border-color: #477aa8; outline: 2px solid #dce9f5; outline-offset: 1px; }
	.setup-form button { display: inline-flex; min-height: 2.7rem; align-items: center; justify-content: center; gap: 0.5rem; margin-top: 0.8rem; border: 0; border-radius: 6px; background: #245d88; color: #fff; font: inherit; font-weight: 650; cursor: pointer; }
	.setup-form button:disabled { cursor: not-allowed; opacity: 0.55; }
	.setup-form button.secondary { border: 1px solid #aeb8c5; background: #fff; color: #2f4d68; }
	.key-bundle { display: grid; gap: 0.55rem; margin-top: 1.2rem; padding-top: 1.2rem; border-top: 1px solid #e0e4ea; }
	.key-bundle label { color: #343b48; font-size: 0.86rem; font-weight: 600; }
	.key-bundle div { display: grid; grid-template-columns: minmax(0, 1fr) 2.7rem; gap: 0.5rem; }
	.key-bundle input { min-width: 0; padding: 0.6rem 0.7rem; border: 1px solid #cbd1da; border-radius: 6px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
	.key-bundle button { display: grid; place-items: center; border: 1px solid #cbd1da; border-radius: 6px; background: #fff; color: #33485d; cursor: pointer; }
	.setup-message { margin: 1rem 0 0; color: #535d6d; font-size: 0.88rem; }
	.promotion-status { display: flex; align-items: flex-start; gap: 0.6rem; margin-top: 1rem; padding: 0.75rem 0; border-top: 1px solid #e0e4ea; color: #33485d; }
	.promotion-status div { display: grid; gap: 0.2rem; min-width: 0; }
	.promotion-status strong { font-size: 0.86rem; }
	.promotion-status span { overflow-wrap: anywhere; color: #687080; font-size: 0.76rem; }
	:global(.spin) { animation: spin 0.9s linear infinite; }
	@keyframes spin { to { transform: rotate(360deg); } }
	@media (max-width: 640px) { .setup-shell { margin: 1rem auto; padding: 1rem; } }
</style>
