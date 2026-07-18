	<script lang="ts">
		import { onMount } from 'svelte';
		import { LockKeyhole } from '@lucide/svelte';
		import GenerationWorkspace from '$lib/components/GenerationWorkspace.svelte';
		import HistoryPanel from '$lib/components/HistoryPanel.svelte';
		import ServiceStatus from '$lib/components/ServiceStatus.svelte';
		import SetupWizard from '$lib/components/SetupWizard.svelte';

		let bootstrapStatus: 'loading' | 'ready' | 'reconciling' | 'setup_required' | 'unavailable' = 'loading';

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
<section class="page-heading" aria-labelledby="page-title">
	<p class="section-kicker">工作台</p>
	<h1 id="page-title">文生图工作台</h1>
	<p>创建、跟踪并管理图片任务。</p>
</section>

<div class="workspace-layout">
	<div class="workspace-main-column">
		<GenerationWorkspace />
		<HistoryPanel />
	</div>

	<aside class="side-rail" aria-label="账户与服务信息">
	<section class="status-panel" aria-labelledby="session-status-title">
			<div class="panel-heading">
				<div class="heading-icon">
					<LockKeyhole aria-hidden="true" size={17} strokeWidth={1.8} />
				</div>
				<div>
					<h2 id="session-status-title">账户会话</h2>
					<p>单点登录</p>
				</div>
			</div>
			<div class="status-row"><span class="status-dot status-idle"></span><span>会话状态见顶部账户入口</span></div>
			<p class="panel-copy">提交任务前请确认已从 New API 完成单点登录。</p>
		</section>

		<ServiceStatus />
	</aside>
</div>
{/if}

<style>
	.bootstrap-state { margin: clamp(3rem, 12vh, 8rem) auto; text-align: center; color: #667080; }
</style>
