<script lang="ts">
import { onMount } from 'svelte';
import { resolve } from '$app/paths';
	import { CheckCircle2, CircleAlert, Clock3, Download, Image as ImageIcon, RefreshCw, Trash2, XCircle } from '@lucide/svelte';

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
	};
	type JobDetail = JobSummary & { images: Array<{ id: string; mime_type: string; position: number }>; prompt: string | null; params: Record<string, unknown> | null; attempts: Array<{ request_id: string | null; status: string; billing: { net_quota: number } | null }> };

	let jobs: JobSummary[] = $state([]);
	let nextCursor: string | null = $state(null);
	let selected: JobDetail | null = $state(null);
	let loading = $state(true);
	let error = $state('');
	let busyId = $state('');

	onMount(() => {
		void load();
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

	async function mutate(job: JobSummary, action: 'cancel' | 'delete' | 'retry'): Promise<void> {
		busyId = job.id;
		try {
			const meResponse = await request('/api/v1/me');
			if (!meResponse.ok) {
				throw new Error(meResponse.status === 503 ? '身份服务暂时不可用。' : '会话已失效，请从 New API 重新登录。');
			}
			const me = (await meResponse.json()) as { csrf_token: string };
			const path = action === 'delete' ? `/api/v1/jobs/${job.id}` : action === 'cancel' ? `/api/v1/jobs/${job.id}/cancel` : `/api/v1/jobs/${job.id}/retry`;
			const init: RequestInit = { method: action === 'delete' ? 'DELETE' : 'POST', headers: { 'X-CSRF-Token': me.csrf_token, Origin: window.location.origin } };
			if (action === 'retry') init.headers = { ...init.headers, 'Idempotency-Key': crypto.randomUUID() };
			const response = await request(path, init);
			if (!response.ok) {
				if (response.status === 401) throw new Error('会话已失效，请从 New API 重新登录。');
				if (response.status === 403) throw new Error('请求验证失败，请刷新页面后重试。');
				if (response.status === 503) throw new Error('服务暂时不可用，请稍后重试。');
				throw new Error('操作暂时无法完成。');
			}
			await load();
			selected = null;
		} catch (caught) {
			error = caught instanceof Error ? caught.message : '操作暂时无法完成。';
		} finally {
			busyId = '';
		}
	}

	function statusLabel(status: string): string {
		return ({ queued: '排队中', processing: '处理中', succeeded: '已完成', failed: '失败', uncertain: '待确认', cancelled: '已取消' } as Record<string, string>)[status] ?? status;
	}

	function imageUrl(imageId: string): string { return `/api/v1/images/${imageId}/content`; }
</script>

<section class="history-panel" aria-labelledby="history-title">
	<header class="panel-toolbar"><div><p class="section-kicker">任务记录</p><h2 id="history-title">历史图片</h2></div><button class="icon-button" type="button" onclick={() => void load()} disabled={loading} aria-label="刷新历史" title="刷新"><RefreshCw class={loading ? 'status-spin' : undefined} size={16} /></button></header>
	{#if error}<p class="workspace-notice workspace-error" role="alert">{error}</p>{/if}
	{#if loading && jobs.length === 0}<p class="empty-state">正在读取历史任务…</p>{:else if jobs.length === 0}<p class="empty-state">还没有生成记录。</p>{:else}<div class="history-list">{#each jobs as job (job.id)}<article class="history-item"><div class="history-thumb">{#if job.status === 'succeeded'}<CheckCircle2 aria-hidden="true" size={20} />{:else if job.status === 'failed' || job.status === 'uncertain'}<CircleAlert aria-hidden="true" size={20} />{:else if job.status === 'cancelled'}<XCircle aria-hidden="true" size={20} />{:else}<Clock3 aria-hidden="true" size={20} />{/if}</div><div class="history-item-main"><div class="history-item-heading"><strong>{job.model}</strong><span class="history-status">{statusLabel(job.status)}</span></div><p>{new Date(job.created_at).toLocaleString()} · {job.mode === 'edit' ? '图片编辑' : '文生图'} · {job.image_count} 张</p></div><div class="history-actions"><button class="icon-button" type="button" onclick={() => void openJob(job.id)} aria-label="查看任务详情" title="查看详情"><ImageIcon size={15} /></button>{#if job.status === 'failed' || job.status === 'uncertain'}<button class="icon-button" type="button" onclick={() => void mutate(job, 'retry')} disabled={busyId === job.id} aria-label="重试任务" title="重试"><RefreshCw size={15} /></button>{/if}{#if job.status === 'queued' || job.status === 'processing'}<button class="icon-button" type="button" onclick={() => void mutate(job, 'cancel')} disabled={busyId === job.id} aria-label="取消任务" title="取消"><XCircle size={15} /></button>{/if}{#if !['queued', 'processing'].includes(job.status)}<button class="icon-button" type="button" onclick={() => void mutate(job, 'delete')} disabled={busyId === job.id} aria-label="删除任务" title="删除"><Trash2 size={15} /></button>{/if}</div></article>{/each}</div>{#if nextCursor}<button class="secondary-button history-more" type="button" onclick={() => void load(true)} disabled={loading}>加载更多</button>{/if}{/if}
</section>

	{#if selected}<div class="modal-backdrop" role="presentation" onclick={(event) => { if (event.currentTarget === event.target) selected = null; }}><div class="history-modal" role="dialog" aria-modal="true" aria-labelledby="detail-title"><header class="panel-toolbar"><h2 id="detail-title">任务详情</h2><button class="icon-button" type="button" onclick={() => (selected = null)} aria-label="关闭详情" title="关闭"><XCircle size={16} /></button></header><p class="detail-prompt">{selected.prompt ?? '提示词已清理'}</p><div class="detail-images">{#each selected.images as image (image.id)}<a href={resolve('/api/v1/images/[image_id]/content', { image_id: image.id })} target="_blank" rel="noreferrer"><img src={imageUrl(image.id)} alt={`生成图片 ${image.position + 1}`} loading="lazy" /><span><Download size={13} />下载</span></a>{/each}</div></div></div>{/if}
