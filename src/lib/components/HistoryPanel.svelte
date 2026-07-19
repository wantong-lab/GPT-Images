<script lang="ts">
	import { onMount } from 'svelte';
	import { resolve } from '$app/paths';
	import {
		CheckCircle2,
		CircleAlert,
		Clock3,
		Download,
		Image as ImageIcon,
		ImagePlus,
		LoaderCircle,
		Plus,
		RefreshCw,
		Trash2,
		XCircle
	} from '@lucide/svelte';

	interface Props {
		mobileActive?: boolean;
		onedit?: (request: { imageId: string; title: string }) => void;
		onnew?: () => void;
		onregenerated?: (jobId: string) => void;
	}

	let {
		mobileActive = false,
		onedit = () => undefined,
		onnew = () => undefined,
		onregenerated = () => undefined
	}: Props = $props();

	type JobSummary = {
		attempt_count: number;
		created_at: string;
		error: { message?: string } | null;
		finished_at: string | null;
		id: string;
		image_count: number;
		mode: string;
		model: string;
		requested_outputs: number;
		status: string;
		title: string;
	};
	type JobDetail = JobSummary & {
		attempts: Array<{
			billing: { net_quota: number } | null;
			request_id: string | null;
			status: string;
		}>;
		images: Array<{
			height: number;
			id: string;
			mime_type: string;
			position: number;
			width: number;
		}>;
		params: Record<string, unknown> | null;
		prompt: string | null;
	};

	let jobs: JobSummary[] = $state([]);
	let nextCursor: string | null = $state(null);
	let selected: JobDetail | null = $state(null);
	let loading = $state(true);
	let error = $state('');
	let notice = $state('');
	let busyId = $state('');

	onMount(() => {
		void load();
		const refreshOnJobChange = () => void load();
		window.addEventListener('image-jobs-changed', refreshOnJobChange);
		return () => window.removeEventListener('image-jobs-changed', refreshOnJobChange);
	});

	async function request(path: string, init: RequestInit = {}): Promise<Response> {
		return fetch(path, { ...init, cache: 'no-store', headers: { Accept: 'application/json', ...(init.headers ?? {}) } });
	}

	async function load(append = false): Promise<void> {
		loading = true;
		try {
			const query = append && nextCursor ? `limit=30&cursor=${encodeURIComponent(nextCursor)}` : 'limit=30';
			const response = await request(`/api/v1/jobs?${query}`);
			if (!response.ok) throw new Error('历史任务暂时不可用。');
			const payload = (await response.json()) as { jobs: JobSummary[]; next_cursor: string | null };
			jobs = append ? [...jobs, ...payload.jobs] : payload.jobs;
			nextCursor = payload.next_cursor;
		} catch (caught) {
			error = caught instanceof Error ? caught.message : '历史任务暂时不可用。';
		} finally {
			loading = false;
		}
	}

	async function openJob(jobId: string): Promise<void> {
		const response = await request(`/api/v1/jobs/${jobId}`);
		if (response.ok) selected = ((await response.json()) as { job: JobDetail }).job;
	}

	async function mutate(
		job: JobSummary,
		action: 'cancel' | 'delete' | 'regenerate' | 'retry'
	): Promise<void> {
		busyId = job.id;
		error = '';
		notice = '';
		try {
			const meResponse = await request('/api/v1/me');
			if (!meResponse.ok) {
				throw new Error(meResponse.status === 503 ? '身份服务暂时不可用。' : '会话已失效，请从 New API 重新登录。');
			}
			const me = (await meResponse.json()) as { csrf_token: string };
			const path =
				action === 'delete'
					? `/api/v1/jobs/${job.id}`
					: action === 'cancel'
						? `/api/v1/jobs/${job.id}/cancel`
						: action === 'regenerate'
							? `/api/v1/jobs/${job.id}/regenerate`
							: `/api/v1/jobs/${job.id}/retry`;
			const init: RequestInit = { method: action === 'delete' ? 'DELETE' : 'POST', headers: { 'X-CSRF-Token': me.csrf_token, Origin: window.location.origin } };
			if (action === 'retry' || action === 'regenerate') init.headers = { ...init.headers, 'Idempotency-Key': crypto.randomUUID() };
			const response = await request(path, init);
			const payload = (await response.json().catch(() => ({}))) as {
				error?: { message?: string };
				job?: { id: string };
			};
			if (!response.ok) {
				if (response.status === 401) throw new Error('会话已失效，请从 New API 重新登录。');
				if (response.status === 403) throw new Error('请求验证失败，请刷新页面后重试。');
				if (response.status === 503) throw new Error('服务暂时不可用，请稍后重试。');
				throw new Error(payload.error?.message ?? '操作暂时无法完成。');
			}
			await load();
			selected = null;
			if (action === 'regenerate' && payload.job) {
				notice = '重新生成任务已进入队列。';
				onregenerated(payload.job.id);
			} else if (action === 'retry') {
				notice = '重试任务已进入队列。';
			}
		} catch (caught) {
			error = caught instanceof Error ? caught.message : '操作暂时无法完成。';
		} finally {
			busyId = '';
		}
	}

	function statusLabel(status: string): string {
		return ({ queued: '排队中', processing: '处理中', succeeded: '已完成', failed: '失败', uncertain: '待确认', cancelled: '已取消' } as Record<string, string>)[status] ?? status;
	}

	function relativeTime(value: string): string {
		const elapsed = Date.now() - new Date(value).getTime();
		if (!Number.isFinite(elapsed) || elapsed < 0) return new Date(value).toLocaleString();
		const minutes = Math.floor(elapsed / 60_000);
		if (minutes < 1) return '刚刚';
		if (minutes < 60) return `${minutes} 分钟前`;
		const hours = Math.floor(minutes / 60);
		if (hours < 24) return `${hours} 小时前`;
		const days = Math.floor(hours / 24);
		if (days < 7) return `${days} 天前`;
		return new Date(value).toLocaleDateString();
	}

	function editImage(imageId: string, title: string): void {
		onedit({ imageId, title });
		selected = null;
	}

	function regenerateSelected(): void {
		if (selected) void mutate(selected, 'regenerate');
	}

	function imageUrl(imageId: string): string { return `/api/v1/images/${imageId}/content`; }
	function imageExtension(mimeType: string): string {
		return mimeType === 'image/jpeg' ? 'jpg' : mimeType.replace('image/', '');
	}
</script>

<aside class="studio-history" class:mobile-active={mobileActive} aria-labelledby="history-title">
	<div class="studio-history-tools">
		<button class="studio-primary-button studio-new-button" type="button" onclick={onnew}><Plus aria-hidden="true" size={16} />新建创作</button>
	</div>
	<header class="studio-history-heading">
		<div><p>任务记录</p><h2 id="history-title">历史图片</h2></div>
		<button class="studio-icon-button" type="button" onclick={() => void load()} disabled={loading} aria-label="刷新历史" title="刷新"><RefreshCw class={loading ? 'status-spin' : undefined} size={16} /></button>
	</header>
	{#if error}<p class="workspace-notice workspace-error" role="alert">{error}</p>{/if}
	{#if notice}<p class="workspace-notice workspace-success" role="status">{notice}</p>{/if}
	{#if loading && jobs.length === 0}
		<p class="studio-history-empty">正在读取历史任务…</p>
	{:else if jobs.length === 0}
		<p class="studio-history-empty">还没有生成记录。</p>
	{:else}
		<div class="studio-history-list">
			{#each jobs as job (job.id)}
				<article class="studio-history-item">
					<button class="studio-history-open" type="button" onclick={() => void openJob(job.id)}>
						<span class="studio-history-thumb" class:succeeded={job.status === 'succeeded'} class:error={job.status === 'failed' || job.status === 'uncertain'}>
							{#if job.status === 'succeeded'}<CheckCircle2 aria-hidden="true" size={18} />{:else if job.status === 'failed' || job.status === 'uncertain'}<CircleAlert aria-hidden="true" size={18} />{:else if job.status === 'cancelled'}<XCircle aria-hidden="true" size={18} />{:else}<Clock3 aria-hidden="true" size={18} />{/if}
						</span>
						<span class="studio-history-copy"><strong>{job.title}</strong><span>{relativeTime(job.created_at)} · {job.image_count} 张图片 · {job.model}</span></span>
						<span class="studio-history-status">{statusLabel(job.status)}</span>
					</button>
					<div class="studio-history-actions">
						<button type="button" onclick={() => void openJob(job.id)} aria-label="查看任务详情" title="查看详情"><ImageIcon size={14} /></button>
						{#if job.status === 'failed' || job.status === 'uncertain'}<button type="button" onclick={() => void mutate(job, 'retry')} disabled={busyId === job.id} aria-label="重试任务" title="重试"><RefreshCw size={14} /></button>{/if}
						{#if job.status === 'succeeded'}<button type="button" onclick={() => void mutate(job, 'regenerate')} disabled={busyId === job.id} aria-label="重新生成任务" title="重新生成">{#if busyId === job.id}<LoaderCircle class="status-spin" size={14} />{:else}<RefreshCw size={14} />{/if}</button>{/if}
						{#if job.status === 'queued' || job.status === 'processing'}<button type="button" onclick={() => void mutate(job, 'cancel')} disabled={busyId === job.id} aria-label="取消任务" title="取消"><XCircle size={14} /></button>{/if}
						{#if !['queued', 'processing'].includes(job.status)}<button type="button" onclick={() => void mutate(job, 'delete')} disabled={busyId === job.id} aria-label="删除任务" title="删除"><Trash2 size={14} /></button>{/if}
					</div>
				</article>
			{/each}
		</div>
		{#if nextCursor}<button class="studio-history-more" type="button" onclick={() => void load(true)} disabled={loading}>加载更多</button>{/if}
	{/if}
</aside>

	{#if selected}
		<div class="modal-backdrop" role="presentation" onclick={(event) => { if (event.currentTarget === event.target) selected = null; }}>
			<div class="history-modal" role="dialog" aria-modal="true" aria-labelledby="detail-title">
				<header class="panel-toolbar">
					<div><small>历史任务</small><h2 id="detail-title">{selected.title}</h2></div>
					<button class="icon-button" type="button" onclick={() => (selected = null)} aria-label="关闭详情" title="关闭"><XCircle size={16} /></button>
				</header>
				<div class="history-detail-meta"><span>{selected.model}</span><span>{statusLabel(selected.status)}</span><span>{relativeTime(selected.created_at)}</span></div>
				<p class="detail-prompt">{selected.prompt ?? '提示词已按保留策略清理'}</p>
				<div class="detail-images">
					{#each selected.images as image (image.id)}
						<figure>
							<img src={imageUrl(image.id)} alt={`生成图片 ${image.position + 1}`} loading="lazy" />
							<div class="history-image-actions">
								<button type="button" onclick={() => editImage(image.id, selected?.title ?? '历史图片')}><ImagePlus size={14} />引用图片继续编辑</button>
								<a href={resolve('/api/v1/images/[image_id]/content', { image_id: image.id })} download={`image-${image.id}.${imageExtension(image.mime_type)}`}><Download size={14} />下载</a>
							</div>
							<figcaption><span>{image.width} × {image.height}</span><span>{image.mime_type.replace('image/', '').toUpperCase()}</span></figcaption>
						</figure>
					{/each}
				</div>
				{#if selected.status === 'succeeded'}
					<footer class="history-modal-footer">
						<button type="button" onclick={regenerateSelected} disabled={busyId === selected.id}>
							<RefreshCw class={busyId === selected.id ? 'status-spin' : undefined} size={14} />重新生成
						</button>
					</footer>
				{/if}
			</div>
		</div>
	{/if}
