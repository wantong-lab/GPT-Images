<script lang="ts">
	import { LockKeyhole } from '@lucide/svelte';
	import GenerationWorkspace from '$lib/components/GenerationWorkspace.svelte';
	import HistoryPanel from '$lib/components/HistoryPanel.svelte';
	import ServiceStatus from '$lib/components/ServiceStatus.svelte';
</script>

<svelte:head>
	<title>文生图工作台</title>
	<meta name="description" content="登录后创建和管理图片生成任务。" />
</svelte:head>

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
