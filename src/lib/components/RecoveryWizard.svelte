<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import { CircleCheck, LoaderCircle, PlugZap, RotateCcwKey, Save } from '@lucide/svelte';

	const PROMOTION_RETRY_DELAY_MS = 3_000;
	const PROMOTION_WAIT_WINDOW_MS = 9 * 60_000;
	const MAX_FAILED_PROBE_RETRIES = 3;

	interface PromotionProgress {
		phase: 'acked' | 'commit_decided' | 'committed' | 'expired' | 'failed' | 'prepared' | 'probing' | 'waiting';
		probes?: Record<'public' | 'web' | 'worker', string>;
		promotionId?: string;
		promotion_id?: string;
		revision?: number;
	}

	let csrfToken = '';
	let busy = true;
	let message = '';
	let candidateVersion = 0;
	let publicUrl = '';
	let webUrl = '';
	let workerUrl = '';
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

	async function responseMessage(response: Response): Promise<string> {
		try {
			const body = (await response.json()) as { error?: { message?: string } };
			return body.error?.message ?? '恢复请求失败。';
		} catch {
			return '恢复请求失败。';
		}
	}

	async function loadState(): Promise<void> {
		const response = await fetch('/api/v1/recovery/state', { cache: 'no-store' });
		if (!response.ok) throw new Error(await responseMessage(response));
		const body = (await response.json()) as {
			address_draft: {
				new_api_public_url: string;
				new_api_web_url: string;
				new_api_worker_url: string;
				version: number;
			} | null;
		};
		if (body.address_draft) {
			candidateVersion = body.address_draft.version;
			publicUrl = body.address_draft.new_api_public_url;
			webUrl = body.address_draft.new_api_web_url;
			workerUrl = body.address_draft.new_api_worker_url;
		}
	}

	onMount(async () => {
		const fragment = new URLSearchParams(window.location.hash.slice(1));
		const token = fragment.get('token');
		history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
		try {
			if (!token) throw new Error('恢复链接无效或已失效。');
			const response = await fetch('/api/v1/recovery/session', {
				body: JSON.stringify({ token }),
				headers: { 'Content-Type': 'application/json' },
				method: 'POST'
			});
			if (!response.ok) throw new Error(await responseMessage(response));
			const body = (await response.json()) as { csrf_token: string };
			csrfToken = body.csrf_token;
			await loadState();
		} catch (error) {
			message = error instanceof Error ? error.message : '无法进入恢复流程。';
		} finally {
			busy = false;
		}
	});

	async function save(): Promise<void> {
		if (!csrfToken || busy) return;
		busy = true;
		message = '';
		try {
			const response = await fetch('/api/v1/recovery/addresses', {
				body: JSON.stringify({
					expected_candidate_version: candidateVersion,
					new_api_public_url: publicUrl,
					new_api_web_url: webUrl,
					new_api_worker_url: workerUrl
				}),
				headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
				method: 'PUT'
			});
			if (!response.ok) throw new Error(await responseMessage(response));
			const body = (await response.json()) as { candidate_version: number };
			candidateVersion = body.candidate_version;
			message = '地址草稿已保存。';
		} catch (error) {
			message = error instanceof Error ? error.message : '地址保存失败。';
		} finally {
			busy = false;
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
			message = '等待 New API 超时，请重新提交候选后再试。';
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
			message = '连接验证未通过，请修正地址后重试。';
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
			const response = await fetch(`/api/v1/recovery/promotions/${encodeURIComponent(promotionId)}`, {
				cache: 'no-store',
				signal: controller.signal
			});
			if (!loopIsActive(generation)) return;
			if (!response.ok) throw new Error(await responseMessage(response));
			const progress = (await response.json()) as PromotionProgress;
			if (!loopIsActive(generation)) return;
			applyProgress(progress);
			if (progress.phase === 'acked') {
				message = 'New API 连接已恢复。';
				return;
			}
			if (progress.phase === 'expired' || progress.phase === 'failed') {
				message = '连接验证未通过，请修正地址后重试。';
				return;
			}
			if (retryFailedProbes(progress, generation)) return;
			schedulePromotionTimer(generation, () => void pollPromotion(generation), 1_500);
		} catch (error) {
			if (loopIsActive(generation) && !controller.signal.aborted) {
				message = error instanceof Error ? error.message : '恢复状态读取失败。';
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
			const response = await fetch('/api/v1/recovery/promotions', {
				headers: { 'X-CSRF-Token': csrfToken },
				method: 'POST',
				signal: controller.signal
			});
			if (!loopIsActive(generation)) return;
			if (!response.ok) throw new Error(await responseMessage(response));
			const progress = (await response.json()) as PromotionProgress;
			if (!loopIsActive(generation)) return;
			applyProgress(progress);
			if (progress.phase === 'waiting') {
				message = '等待 New API 提交恢复候选。';
				schedulePromotionStart(generation);
			} else if (progress.phase === 'acked') {
				message = 'New API 连接已恢复。';
			} else if (progress.phase === 'expired' || progress.phase === 'failed') {
				message = '连接验证未通过，请修正地址后重试。';
			} else if (retryFailedProbes(progress, generation)) {
				return;
			} else if (promotionId) {
				message = '正在验证 New API 连接。';
				schedulePromotionTimer(generation, () => void pollPromotion(generation), 1_000);
			}
		} catch (error) {
			if (loopIsActive(generation) && !controller.signal.aborted) {
				message = error instanceof Error ? error.message : '恢复验证失败。';
			}
		} finally {
			if (promotionRequest === controller) promotionRequest = undefined;
			if (loopIsActive(generation)) busy = false;
		}
	}
</script>

<svelte:head><title>恢复 New API 连接</title><meta name="referrer" content="no-referrer" /></svelte:head>

<section class="recovery-shell" aria-labelledby="recovery-title">
	<header><RotateCcwKey aria-hidden="true" size={21} /><h1 id="recovery-title">恢复 New API 连接</h1></header>
	{#if busy}
		<p role="status">正在验证恢复凭据...</p>
	{:else if csrfToken}
		<form onsubmit={(event) => { event.preventDefault(); void save(); }}>
			<label for="recovery-public">New API 公网地址</label>
			<input id="recovery-public" bind:value={publicUrl} required type="url" />
			<label for="recovery-web">New API Web 服务地址</label>
			<input id="recovery-web" bind:value={webUrl} required type="url" />
			<label for="recovery-worker">New API Worker 服务地址</label>
			<input id="recovery-worker" bind:value={workerUrl} required type="url" />
			<button disabled={busy} type="submit"><Save aria-hidden="true" size={17} /><span>保存地址</span></button>
			<button class="secondary" disabled={busy || candidateVersion < 1} onclick={() => void startPromotion(true)} type="button"><PlugZap aria-hidden="true" size={17} /><span>验证并恢复</span></button>
		</form>
		{#if promotionPhase}
			<div class="promotion-status" role="status">
				{#if promotionPhase === 'acked'}<CircleCheck aria-hidden="true" size={17} />{:else}<LoaderCircle class={promotionPhase !== 'failed' && promotionPhase !== 'expired' ? 'spin' : ''} aria-hidden="true" size={17} />{/if}
				<div><strong>{promotionPhase}</strong>{#if probeSummary}<span>{probeSummary}</span>{/if}</div>
			</div>
		{/if}
	{/if}
	{#if message}<p role="status">{message}</p>{/if}
</section>

<style>
	.recovery-shell { width: min(100%, 680px); margin: clamp(2rem, 8vh, 6rem) auto; padding: 1.5rem; border: 1px solid #d9dde5; border-radius: 8px; background: #fff; }
	header { display: flex; align-items: center; gap: 0.75rem; margin-bottom: 1.4rem; }
	h1 { margin: 0; font-size: 1.35rem; letter-spacing: 0; }
	form { display: grid; gap: 0.7rem; }
	label { margin-top: 0.35rem; font-size: 0.86rem; font-weight: 600; }
	input { min-height: 2.7rem; padding: 0.65rem 0.75rem; border: 1px solid #cbd1da; border-radius: 6px; font: inherit; }
	button { display: inline-flex; min-height: 2.7rem; align-items: center; justify-content: center; gap: 0.5rem; margin-top: 0.8rem; border: 0; border-radius: 6px; background: #245d88; color: #fff; font: inherit; font-weight: 650; }
	button.secondary { border: 1px solid #aeb8c5; background: #fff; color: #2f4d68; }
	p { color: #535d6d; }
	.promotion-status { display: flex; align-items: flex-start; gap: 0.6rem; margin-top: 1rem; padding-top: 0.75rem; border-top: 1px solid #e0e4ea; color: #33485d; }
	.promotion-status div { display: grid; gap: 0.2rem; min-width: 0; }
	.promotion-status strong { font-size: 0.86rem; }
	.promotion-status span { overflow-wrap: anywhere; color: #687080; font-size: 0.76rem; }
	:global(.spin) { animation: spin 0.9s linear infinite; }
	@keyframes spin { to { transform: rotate(360deg); } }
	@media (max-width: 640px) { .recovery-shell { margin: 1rem auto; padding: 1rem; } }
</style>
