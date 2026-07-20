	<script lang="ts">
		import { onMount } from 'svelte';
		import { History, SlidersHorizontal, WandSparkles } from '@lucide/svelte';
		import GenerationWorkspace from '$lib/components/GenerationWorkspace.svelte';
		import HistoryPanel from '$lib/components/HistoryPanel.svelte';
		import SetupWizard from '$lib/components/SetupWizard.svelte';

		let bootstrapStatus: 'loading' | 'ready' | 'reconciling' | 'setup_required' | 'unavailable' = $state('loading');
		let mobilePanel: 'history' | 'create' | 'settings' = $state('create');
		let newSessionVersion = $state(0);
		let conversationRequest: { conversationId: string; version: number } | null = $state(null);
		let activeConversationId: string | null = $state(null);
		let requestVersion = $state(0);

		onMount(async () => {
			try {
				const response = await fetch('/api/v1/integration/bootstrap-status', { cache: 'no-store' });
				if (!response.ok) throw new Error('bootstrap unavailable');
				const body = (await response.json()) as { status?: string };
				if (body.status === 'ready' || body.status === 'reconciling' || body.status === 'setup_required') {
					bootstrapStatus = body.status;
				} else {
					bootstrapStatus = 'unavailable';
				}
			} catch {
				bootstrapStatus = 'unavailable';
			}
		});
	</script>

<svelte:head>
	<title>文生图工作台</title>
	<meta name="description" content="登录后创建和管理图片生成任务。" />
</svelte:head>

{#if bootstrapStatus === 'setup_required'}
	<SetupWizard />
{:else if bootstrapStatus === 'loading'}
	<p class="bootstrap-state" role="status">正在加载...</p>
{:else if bootstrapStatus === 'reconciling'}
	<p class="bootstrap-state" role="status">集成配置正在收敛，请稍后刷新。</p>
{:else if bootstrapStatus === 'unavailable'}
	<p class="bootstrap-state" role="alert">服务状态暂时不可用。</p>
{:else}
<div class="studio-page">
		<HistoryPanel
			{activeConversationId}
			mobileActive={mobilePanel === 'history'}
			ondelete={(conversationId) => {
				if (activeConversationId !== conversationId) return;
				activeConversationId = null;
				newSessionVersion += 1;
				conversationRequest = null;
			}}
			onnew={() => {
				newSessionVersion += 1;
				conversationRequest = null;
				activeConversationId = null;
				mobilePanel = 'create';
			}}
			onselect={(conversationId) => {
				requestVersion += 1;
				conversationRequest = { conversationId, version: requestVersion };
				activeConversationId = conversationId;
				mobilePanel = 'create';
			}}
		/>
		<GenerationWorkspace
			{conversationRequest}
			mobilePanel={mobilePanel}
			{newSessionVersion}
			onconversationchange={(conversationId) => (activeConversationId = conversationId)}
		/>
	<nav class="studio-mobile-nav" aria-label="移动端工作区导航">
		<button type="button" class:active={mobilePanel === 'history'} aria-current={mobilePanel === 'history' ? 'page' : undefined} onclick={() => (mobilePanel = 'history')}>
			<History aria-hidden="true" size={17} /><span>历史</span>
		</button>
		<button type="button" class:active={mobilePanel === 'create'} aria-current={mobilePanel === 'create' ? 'page' : undefined} onclick={() => (mobilePanel = 'create')}>
			<WandSparkles aria-hidden="true" size={17} /><span>创作</span>
		</button>
		<button type="button" class:active={mobilePanel === 'settings'} aria-current={mobilePanel === 'settings' ? 'page' : undefined} onclick={() => (mobilePanel = 'settings')}>
			<SlidersHorizontal aria-hidden="true" size={17} /><span>参数</span>
		</button>
	</nav>
</div>
{/if}

<style>
	.bootstrap-state { margin: clamp(3rem, 12vh, 8rem) auto; text-align: center; color: #aeb4bc; }
</style>
