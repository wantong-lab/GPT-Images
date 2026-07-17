<script lang="ts">
	import { onMount } from 'svelte';
	import {
		ImagePlus,
		LoaderCircle,
		SlidersHorizontal,
		Trash2,
		Upload,
		WandSparkles
	} from '@lucide/svelte';

	type Token = {
		expires_at: number | null;
		id: number;
		masked_key: string;
		name: string;
		remaining_quota: number;
		status: string;
		unlimited_quota: boolean;
	};
	type Model = {
		capabilities: Record<string, unknown>;
		display_name: string;
		id: string;
		reservation_bytes_per_output: number;
	};
	type Me = {
		csrf_token: string;
		storage: { quota_bytes: number | null; reserved_bytes: number; temporary_bytes: number; used_bytes: number; unlimited: boolean };
		user: { username: string; role: number };
	};
	type Job = { id: string; status: string; image_count?: number; error?: { message?: string } | null; images?: Array<{ id: string; mime_type: string }> };

	let me: Me | null = $state(null);
	let tokens: Token[] = $state([]);
	let models: Model[] = $state([]);
	let selectedTokenId = $state('');
	let selectedModel = $state('');
	let prompt = $state('');
	let n = $state(1);
	let size = $state('1024x1024');
	let quality = $state('high');
	let outputFormat = $state('png');
	let background = $state('opaque');
	let inputFidelity = $state('high');
	let references: File[] = $state([]);
	let mask: File | null = $state(null);
	let busy = $state(false);
	let loading = $state(true);
	let message = $state('');
	let error = $state('');
	let currentJob: Job | null = $state(null);
	let fileInput: HTMLInputElement;
	let maskInput: HTMLInputElement;
	let pollTimer: ReturnType<typeof setTimeout> | undefined;

	const selectedCapabilities = $derived(models.find((model) => model.id === selectedModel)?.capabilities as Record<string, unknown> | undefined);
	const sizes = $derived(Array.isArray(selectedCapabilities?.size) ? selectedCapabilities.size as string[] : []);
	const qualityOptions = $derived(Array.isArray(selectedCapabilities?.quality) ? selectedCapabilities.quality as string[] : []);
	const formatOptions = $derived(Array.isArray(selectedCapabilities?.output_format) ? selectedCapabilities.output_format as string[] : []);
	const backgroundOptions = $derived(Array.isArray(selectedCapabilities?.background) ? selectedCapabilities.background as string[] : []);
	const maxOutputs = $derived(typeof (selectedCapabilities?.n as { max?: unknown } | undefined)?.max === 'number' ? Number((selectedCapabilities?.n as { max: number }).max) : 1);
	const storage = $derived.by(() => (me === null ? null : me.storage));
	const quotaUsed = $derived(storage ? storage.used_bytes + storage.temporary_bytes + storage.reserved_bytes : 0);
	const quotaRemaining = $derived(!storage || storage.unlimited || storage.quota_bytes === null ? null : Math.max(0, storage.quota_bytes - quotaUsed));
	const overQuota = $derived(Boolean(storage && !storage.unlimited && storage.quota_bytes !== null && quotaUsed >= storage.quota_bytes));
	const canEdit = $derived(references.length > 0);

	function formatBytes(value: number): string {
		if (!Number.isFinite(value) || value < 0) return '0 B';
		if (value < 1024) return `${Math.round(value)} B`;
		const units = ['KiB', 'MiB', 'GiB', 'TiB'];
		let amount = value;
		let unit = 'B';
		for (const candidate of units) {
			amount /= 1024;
			unit = candidate;
			if (amount < 1024 || candidate === units.at(-1)) break;
		}
		return `${amount.toFixed(amount >= 10 ? 0 : 1)} ${unit}`;
	}

	onMount(() => {
		void loadAccount();
		return () => {
			if (pollTimer) clearTimeout(pollTimer);
		};
	});

	async function api(path: string, init: RequestInit = {}): Promise<Response> {
		return fetch(path, { ...init, cache: 'no-store', headers: { Accept: 'application/json', ...(init.headers ?? {}) } });
	}

	async function loadAccount(): Promise<void> {
		loading = true;
		error = '';
		try {
			const accountResponse = await api('/api/v1/me');
			if (!accountResponse.ok) throw new Error('请先从 New API 登录。');
			me = (await accountResponse.json()) as Me;
			const tokenResponse = await api('/api/v1/tokens');
			if (!tokenResponse.ok) throw new Error('密钥列表暂时不可用。');
			tokens = ((await tokenResponse.json()) as { tokens: Token[] }).tokens.filter((token) => token.status === 'enabled');
			selectedTokenId = String(tokens[0]?.id ?? '');
			if (selectedTokenId) await loadModels();
		} catch (caught) {
			error = caught instanceof Error ? caught.message : '账户信息暂时不可用。';
		} finally {
			loading = false;
		}
	}

	async function loadModels(): Promise<void> {
		if (!selectedTokenId) return;
		const response = await api(`/api/v1/tokens/${selectedTokenId}/models`);
		if (!response.ok) {
			models = [];
			selectedModel = '';
			throw new Error('所选密钥没有可用模型。');
		}
		models = ((await response.json()) as { models: Model[] }).models;
		selectedModel = models[0]?.id ?? '';
		const first = models[0]?.capabilities ?? {};
		if (Array.isArray(first.size) && first.size.length > 0) size = String(first.size[0]);
		if (Array.isArray(first.quality) && first.quality.length > 0) quality = String(first.quality[0]);
		if (Array.isArray(first.output_format) && first.output_format.length > 0) outputFormat = String(first.output_format[0]);
		if (Array.isArray(first.background) && first.background.length > 0) background = String(first.background[0]);
		if (first.n && typeof first.n === 'object' && 'default' in first.n) n = Number((first.n as { default: number }).default);
	}

	function onTokenChange(): void {
		void loadModels().catch((caught) => (error = caught instanceof Error ? caught.message : '模型加载失败。'));
	}

	function onModelChange(): void {
		const model = models.find((candidate) => candidate.id === selectedModel);
		const next = model?.capabilities ?? {};
		if (Array.isArray(next.size)) size = String(next.size[0] ?? '');
		if (Array.isArray(next.quality)) quality = String(next.quality[0] ?? '');
		if (Array.isArray(next.output_format)) outputFormat = String(next.output_format[0] ?? '');
		if (Array.isArray(next.background)) background = String(next.background[0] ?? '');
		if (next.n && typeof next.n === 'object' && 'default' in next.n) n = Number((next.n as { default: number }).default);
	}

	function addFiles(event: Event, kind: 'reference' | 'mask'): void {
		const input = event.currentTarget as HTMLInputElement;
		const selected = Array.from(input.files ?? []);
		if (kind === 'mask') {
			mask = selected[0] ?? null;
		} else {
			references = [...references, ...selected].slice(0, 10);
		}
		input.value = '';
	}

	function removeReference(index: number): void {
		references = references.filter((_file, candidate) => candidate !== index);
	}

	async function submit(): Promise<void> {
		if (!me || !selectedTokenId || !selectedModel || !prompt.trim()) {
			error = '请先选择密钥、模型并填写提示词。';
			return;
		}
		if (overQuota) {
			error = '存储空间已用尽，请删除历史图片后再提交。';
			return;
		}
		if (mask && references.length === 0) {
			error = '蒙版必须与参考图片一起使用。';
			return;
		}
		busy = true;
		error = '';
		message = '';
		try {
			const form = new FormData();
			form.append('request', JSON.stringify({ token_id: Number(selectedTokenId), prompt: prompt.trim(), model: selectedModel, n, quality, size, output_format: outputFormat, background, ...(references.length > 0 ? { input_fidelity: inputFidelity } : {}) }));
			references.forEach((file) => form.append('images', file, file.name));
			if (mask) form.append('mask', mask, mask.name);
			const response = await api('/api/v1/jobs', { method: 'POST', body: form, headers: { 'Idempotency-Key': crypto.randomUUID(), 'X-CSRF-Token': me.csrf_token, Origin: window.location.origin } });
			const payload = (await response.json()) as { job?: Job; error?: { message?: string } };
			if (!response.ok || !payload.job) throw new Error(payload.error?.message ?? '任务提交失败。');
			currentJob = payload.job;
			message = `任务已提交：${payload.job.id}`;
			void pollJob(payload.job.id);
		} catch (caught) {
			error = caught instanceof Error ? caught.message : '任务提交失败。';
		} finally {
			busy = false;
		}
	}

	async function pollJob(jobId: string): Promise<void> {
		if (pollTimer) clearTimeout(pollTimer);
		try {
			const response = await api(`/api/v1/jobs/${jobId}`);
			if (!response.ok) throw new Error('任务状态暂时不可用。');
			currentJob = (await response.json() as { job: Job }).job;
			if (['queued', 'processing'].includes(currentJob.status)) {
				pollTimer = setTimeout(() => void pollJob(jobId), 1_500);
			} else if (currentJob.status === 'succeeded') {
				message = '图片已生成，可在下方历史记录中查看。';
				await loadAccount();
			} else if (currentJob.error?.message) {
				error = currentJob.error.message;
			}
		} catch (caught) {
			error = caught instanceof Error ? caught.message : '任务状态读取失败。';
		}
	}
</script>

<section class="workspace-card" aria-labelledby="generation-title">
	<header class="workspace-header">
		<div><p class="section-kicker">图片任务</p><h2 id="generation-title">创建图片</h2></div>
		<span class="workspace-state" class:workspace-ready={me && !loading}>
			{#if loading}<LoaderCircle class="status-spin" aria-hidden="true" size={15} />{:else}<WandSparkles aria-hidden="true" size={15} />{/if}
			{loading ? '同步中' : me ? '可提交' : '需要登录'}
		</span>
	</header>
	<form class="generation-form" onsubmit={(event) => { event.preventDefault(); void submit(); }}>
		<fieldset disabled={loading || busy || !me} aria-describedby="workspace-status">
			<legend class="sr-only">图片生成参数</legend>
			<div class="form-field"><label for="token">OpenAPI 密钥</label><select id="token" bind:value={selectedTokenId} onchange={onTokenChange}><option value="">选择密钥</option>{#each tokens as token (token.id)}<option value={token.id}>{token.name} · {token.masked_key}</option>{/each}</select></div>
			<div class="form-field"><label for="prompt">提示词</label><textarea id="prompt" rows="5" bind:value={prompt} placeholder="描述你希望创建的图片"></textarea></div>
			<div class="parameter-grid">
				<div class="form-field"><label for="model">模型</label><select id="model" bind:value={selectedModel} onchange={onModelChange}><option value="">选择模型</option>{#each models as model (model.id)}<option value={model.id}>{model.display_name}</option>{/each}</select></div>
				<div class="form-field"><label for="size">尺寸</label><select id="size" bind:value={size} disabled={!sizes.length}><option value="">选择尺寸</option>{#each sizes as option (option)}<option value={option}>{option}</option>{/each}</select></div>
				<div class="form-field"><label for="count">数量</label><input id="count" type="number" min="1" max={maxOutputs} bind:value={n} /></div>
			</div>
			<div class="parameter-grid parameter-grid-advanced">
				<div class="form-field"><label for="quality">质量</label><select id="quality" bind:value={quality} disabled={!qualityOptions.length}><option value="">选择质量</option>{#each qualityOptions as option (option)}<option value={option}>{option}</option>{/each}</select></div>
				<div class="form-field"><label for="format">输出格式</label><select id="format" bind:value={outputFormat} disabled={!formatOptions.length}><option value="">选择格式</option>{#each formatOptions as option (option)}<option value={option}>{option.toUpperCase()}</option>{/each}</select></div>
				<div class="form-field"><label for="background">背景</label><select id="background" bind:value={background} disabled={!backgroundOptions.length}><option value="">选择背景</option>{#each backgroundOptions as option (option)}<option value={option}>{option === 'opaque' ? '不透明' : option === 'transparent' ? '透明' : '自动'}</option>{/each}</select></div>
			</div>
			<div class="form-field"><span class="field-label">参考图片与蒙版</span><div class="upload-placeholder"><ImagePlus aria-hidden="true" size={20} /><span>{references.length ? `${references.length} 张参考图片${mask ? '，已添加蒙版' : ''}` : '可选，多参考图编辑'}</span><div class="upload-actions"><button type="button" class="secondary-button" onclick={() => fileInput?.click()}><Upload aria-hidden="true" size={15} />添加参考图</button><button type="button" class="secondary-button" onclick={() => maskInput?.click()}><SlidersHorizontal aria-hidden="true" size={15} />添加蒙版</button></div></div><input class="sr-only" bind:this={fileInput} type="file" accept="image/png,image/jpeg,image/webp" multiple onchange={(event) => addFiles(event, 'reference')} /><input class="sr-only" bind:this={maskInput} type="file" accept="image/png" onchange={(event) => addFiles(event, 'mask')} />{#if references.length || mask}<div class="file-list">{#each references as file, index (file.name + index)}<span>{file.name}<button type="button" aria-label={`删除 ${file.name}`} title="删除" onclick={() => removeReference(index)}><Trash2 size={14} /></button></span>{/each}{#if mask}<span>{mask.name}<button type="button" aria-label="删除蒙版" title="删除" onclick={() => (mask = null)}><Trash2 size={14} /></button></span>{/if}</div>{/if}</div>
			<div class="advanced-placeholder"><SlidersHorizontal aria-hidden="true" size={16} /><span>{canEdit ? '编辑模式：输入保真度' : '文生图模式'}</span>{#if canEdit}<select aria-label="输入保真度" bind:value={inputFidelity}><option value="high">高</option><option value="low">低</option></select>{/if}</div>
			<button type="submit" class="primary-button" disabled={busy || !tokens.length || !models.length || overQuota}><WandSparkles aria-hidden="true" size={17} />{busy ? '提交中…' : overQuota ? '空间不足，无法提交' : '提交生成任务'}</button>
		</fieldset>
	</form>
	<div class="quota-summary" aria-label="存储配额"><span>已使用 {formatBytes(me?.storage.used_bytes ?? 0)}</span><span>临时文件 {formatBytes(me?.storage.temporary_bytes ?? 0)}</span><span>任务预留 {formatBytes(me?.storage.reserved_bytes ?? 0)}</span><strong>{quotaRemaining === null ? '无限制' : `剩余 ${formatBytes(quotaRemaining)}`}</strong></div>
	{#if error}<p class="workspace-notice workspace-error" role="alert">{error}</p>{:else if message}<p class="workspace-notice workspace-success" role="status">{message}</p>{:else if overQuota}<p id="workspace-status" class="workspace-notice workspace-error" role="status">存储空间不足，请删除历史图片释放空间后再提交。</p>{:else}<p id="workspace-status" class="workspace-notice" role="status">任务提交后会立即返回 ID，结果将在后台完成。</p>{/if}
	{#if currentJob}<div class="job-progress"><strong>当前任务</strong><span>{currentJob.status}</span><span>{currentJob.id}</span></div>{/if}
</section>
