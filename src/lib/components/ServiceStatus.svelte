<script lang="ts">
	import { Activity, RefreshCw } from '@lucide/svelte';
	import { onMount } from 'svelte';

	type HealthState = 'checking' | 'available' | 'unavailable';

	let healthState: HealthState = $state('checking');
	let controller: AbortController | null = null;

	const statusLabel: Record<HealthState, string> = {
		checking: '检查中',
		available: '运行正常',
		unavailable: '暂不可用'
	};

	async function checkHealth(): Promise<void> {
		controller?.abort();
		controller = new AbortController();
		healthState = 'checking';

		try {
			const response = await fetch('/health/live', {
				cache: 'no-store',
				headers: { Accept: 'application/json' },
				signal: controller.signal
			});
			healthState = response.ok ? 'available' : 'unavailable';
		} catch (error) {
			if (error instanceof DOMException && error.name === 'AbortError') return;
			healthState = 'unavailable';
		}
	}

	onMount(() => {
		void checkHealth();
		return () => controller?.abort();
	});
</script>

<section class="studio-service-status" aria-labelledby="service-status-title">
	<div class="studio-panel-heading">
		<h2 id="service-status-title"><Activity aria-hidden="true" size={15} strokeWidth={1.8} />服务状态</h2>
		<button
			type="button"
			class="studio-icon-button"
			onclick={() => void checkHealth()}
			disabled={healthState === 'checking'}
			aria-label="重新检查服务状态"
			title="重新检查"
		>
			<RefreshCw
				aria-hidden="true"
				class={healthState === 'checking' ? 'status-spin' : undefined}
				size={16}
				strokeWidth={1.8}
			/>
		</button>
	</div>

	<div class="studio-service-row" aria-live="polite" aria-atomic="true">
		<span class="status-dot" class:status-ready={healthState === 'available'} class:status-error={healthState === 'unavailable'}></span>
		<span>{statusLabel[healthState]}</span>
	</div>
</section>
