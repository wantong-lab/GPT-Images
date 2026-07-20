<script lang="ts">
	import { onMount } from 'svelte';
	import {
		CheckCircle2,
		CircleAlert,
		Clock3,
		Image as ImageIcon,
		LoaderCircle,
		Plus,
		RefreshCw,
		Trash2,
		XCircle
	} from '@lucide/svelte';

	interface Props {
		activeConversationId?: string | null;
		mobileActive?: boolean;
		ondelete?: (conversationId: string) => void;
		onnew?: () => void;
		onselect?: (conversationId: string) => void;
	}

	let {
		activeConversationId = null,
		mobileActive = false,
		ondelete = () => undefined,
		onnew = () => undefined,
		onselect = () => undefined
	}: Props = $props();

	type ConversationSummary = {
		created_at: string;
		id: string;
		image_count: number;
		job_count: number;
		latest_job_id: string;
		model: string;
		status: string;
		title: string;
		updated_at: string;
	};
	let conversations: ConversationSummary[] = $state([]);
	let nextCursor: string | null = $state(null);
	let loading = $state(true);
	let error = $state('');
	let notice = $state('');
	let busyId = $state('');

	onMount(() => {
		void load();
		const refreshOnJobChange = () => void load();
		window.addEventListener('image-conversations-changed', refreshOnJobChange);
		return () => window.removeEventListener('image-conversations-changed', refreshOnJobChange);
	});

	async function request(path: string, init: RequestInit = {}): Promise<Response> {
		return fetch(path, { ...init, cache: 'no-store', headers: { Accept: 'application/json', ...(init.headers ?? {}) } });
	}

	async function load(append = false): Promise<void> {
		loading = true;
		try {
			const query = append && nextCursor ? `limit=30&cursor=${encodeURIComponent(nextCursor)}` : 'limit=30';
			const response = await request(`/api/v1/conversations?${query}`);
			if (!response.ok) throw new Error('历史会话暂时不可用。');
			const payload = (await response.json()) as {
				conversations: ConversationSummary[];
				next_cursor: string | null;
			};
			conversations = append
				? [...conversations, ...payload.conversations]
				: payload.conversations;
			nextCursor = payload.next_cursor;
		} catch (caught) {
			error = caught instanceof Error ? caught.message : '历史会话暂时不可用。';
		} finally {
			loading = false;
		}
	}

	function openConversation(conversationId: string): void {
		error = '';
		notice = '';
		onselect(conversationId);
	}

	async function mutate(
		conversation: ConversationSummary,
		action: 'cancel' | 'delete' | 'regenerate' | 'retry'
	): Promise<void> {
		busyId = conversation.id;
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
					? `/api/v1/conversations/${conversation.id}`
					: action === 'cancel'
						? `/api/v1/jobs/${conversation.latest_job_id}/cancel`
						: action === 'regenerate'
							? `/api/v1/jobs/${conversation.latest_job_id}/regenerate`
							: `/api/v1/jobs/${conversation.latest_job_id}/retry`;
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
			if (action === 'regenerate' && payload.job) {
				notice = '重新生成任务已进入队列。';
				onselect(conversation.id);
			} else if (action === 'retry') {
				notice = '重试任务已进入队列。';
				onselect(conversation.id);
			} else if (action === 'cancel' && activeConversationId === conversation.id) {
				onselect(conversation.id);
			} else if (action === 'delete' && activeConversationId === conversation.id) {
				ondelete(conversation.id);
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

</script>

<aside class="studio-history" class:mobile-active={mobileActive} aria-labelledby="history-title">
	<div class="studio-history-tools">
		<button class="studio-primary-button studio-new-button" type="button" onclick={onnew}><Plus aria-hidden="true" size={16} />新建创作</button>
	</div>
	<header class="studio-history-heading">
		<div><p>创作会话</p><h2 id="history-title">历史图片</h2></div>
		<button class="studio-icon-button" type="button" onclick={() => void load()} disabled={loading} aria-label="刷新历史" title="刷新"><RefreshCw class={loading ? 'status-spin' : undefined} size={16} /></button>
	</header>
	{#if error}<p class="workspace-notice workspace-error" role="alert">{error}</p>{/if}
	{#if notice}<p class="workspace-notice workspace-success" role="status">{notice}</p>{/if}
	{#if loading && conversations.length === 0}
		<p class="studio-history-empty">正在读取历史会话…</p>
	{:else if conversations.length === 0}
		<p class="studio-history-empty">还没有生成记录。</p>
	{:else}
		<div class="studio-history-list">
			{#each conversations as conversation (conversation.id)}
				<article class="studio-history-item" class:active={activeConversationId === conversation.id}>
					<button class="studio-history-open" type="button" aria-pressed={activeConversationId === conversation.id} onclick={() => openConversation(conversation.id)}>
						<span class="studio-history-thumb" class:succeeded={conversation.status === 'succeeded'} class:error={conversation.status === 'failed' || conversation.status === 'uncertain'}>
							{#if conversation.status === 'succeeded'}<CheckCircle2 aria-hidden="true" size={18} />{:else if conversation.status === 'failed' || conversation.status === 'uncertain'}<CircleAlert aria-hidden="true" size={18} />{:else if conversation.status === 'cancelled'}<XCircle aria-hidden="true" size={18} />{:else}<Clock3 aria-hidden="true" size={18} />{/if}
						</span>
						<span class="studio-history-copy"><strong>{conversation.title}</strong><span>{relativeTime(conversation.updated_at)} · {conversation.job_count} 次生成 · {conversation.image_count} 张图片</span></span>
						<span class="studio-history-status">{statusLabel(conversation.status)}</span>
					</button>
					<div class="studio-history-actions">
						<button type="button" onclick={() => openConversation(conversation.id)} aria-label="在工作区打开会话" title="在工作区打开"><ImageIcon size={14} /></button>
						{#if conversation.status === 'failed' || conversation.status === 'uncertain'}<button type="button" onclick={() => void mutate(conversation, 'retry')} disabled={busyId === conversation.id} aria-label="重试最新任务" title="重试最新任务"><RefreshCw size={14} /></button>{/if}
						{#if conversation.status === 'succeeded'}<button type="button" onclick={() => void mutate(conversation, 'regenerate')} disabled={busyId === conversation.id} aria-label="重新生成最新任务" title="重新生成最新任务">{#if busyId === conversation.id}<LoaderCircle class="status-spin" size={14} />{:else}<RefreshCw size={14} />{/if}</button>{/if}
						{#if conversation.status === 'queued' || conversation.status === 'processing'}<button type="button" onclick={() => void mutate(conversation, 'cancel')} disabled={busyId === conversation.id} aria-label="取消最新任务" title="取消最新任务"><XCircle size={14} /></button>{/if}
						{#if !['queued', 'processing'].includes(conversation.status)}<button type="button" onclick={() => void mutate(conversation, 'delete')} disabled={busyId === conversation.id} aria-label="删除会话" title="删除会话"><Trash2 size={14} /></button>{/if}
					</div>
				</article>
			{/each}
		</div>
		{#if nextCursor}<button class="studio-history-more" type="button" onclick={() => void load(true)} disabled={loading}>加载更多</button>{/if}
	{/if}
</aside>
