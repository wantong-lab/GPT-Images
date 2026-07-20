<script lang="ts">
	import { onMount } from 'svelte';
	import {
		AlertTriangle,
		CheckCircle2,
		Database,
		LoaderCircle,
		Plus,
		RefreshCw,
		Save,
		Search,
		Server,
		Settings2,
		ShieldCheck,
		SlidersHorizontal,
		UserRound,
		UsersRound,
		X
	} from '@lucide/svelte';

	type Role = 1 | 10 | 100;
	type MeResponse = {
		csrf_token: string;
		user: { id: string; role: Role; username: string };
	};
	type Settings = {
			default_quota_bytes: number;
			generation_service_paused: boolean;
			max_outputs_per_job: number;
		per_user_queued_limit: number;
		per_user_running_limit: number;
		retention_days: number;
		workbench_show_custom_dimensions: boolean;
		workbench_show_quality: boolean;
		workbench_show_resolution: boolean;
		worker_concurrency: number;
	};
		type SettingsResponse = { settings: Settings; sso?: { hmac_configured: boolean } };
		type IntegrationAddresses = {
			availability: 'available' | 'unavailable' | 'unknown';
			candidate_phase: string;
			candidate_version: number;
			current_revision: number | null;
			new_api_public_url: string | null;
			new_api_web_url: string | null;
			new_api_worker_url: string | null;
		};
	type Model = {
		capabilities: Record<string, unknown>;
		display_name: string;
		enabled: boolean;
		model_id: string;
		reservation_bytes_per_output: number;
		updated_at: string;
	};
	type ModelDraft = {
		capabilities: string;
		display_name: string;
		enabled: boolean;
		reservation_bytes_per_output: number;
	};
	type NewModelDraft = ModelDraft & { model_id: string };
	type ModelCatalogResponse = { catalog_version: number; models: Model[] };
	type ModelWriteResponse = { catalog_version: number; model: Model };
	type QuotaResponse = {
		quota: {
			effective_quota_bytes: number | null;
			mode: 'fixed' | 'inherit' | 'unlimited';
			over_quota: boolean;
			quota_bytes: number | null;
			reserved_bytes: number;
			result_bytes: number;
			temporary_bytes: number;
		};
		user: { id: string; new_api_user_id: number; status: number; username: string };
	};
	type ApiErrorPayload = { error?: { code?: string; message?: string; request_id?: string } };

	const EMPTY_SETTINGS: Settings = {
		default_quota_bytes: 5_368_709_120,
		generation_service_paused: true,
		max_outputs_per_job: 10,
		per_user_queued_limit: 3,
		per_user_running_limit: 1,
		retention_days: 0,
		workbench_show_custom_dimensions: false,
		workbench_show_quality: false,
		workbench_show_resolution: false,
		worker_concurrency: 4
	};
	const DEFAULT_MODEL_CAPABILITIES = {
		input_fidelity: ['high', 'low'],
		max_reference_images: 10,
		modes: ['generation', 'edit'],
		n: { default: 1, max: 10, min: 1 },
		output_compression: { default: 100, max: 100, min: 0, step: 1 },
		output_format: ['png', 'jpeg', 'webp'],
		quality: ['auto', 'low', 'medium', 'high'],
		schema_version: 2,
		size: ['auto', '1024x1024', '1536x1024', '1024x1536'],
		size_policy: {
			default_size: '1024x1024',
			max_aspect_ratio: 3,
			max_height: 3824,
			max_pixels: 8_294_400,
			max_width: 3824,
			min_aspect_ratio: 1 / 3,
			min_height: 512,
			min_pixels: 655_360,
			min_width: 512,
			mode: 'arbitrary',
			preset_ratios: ['auto', '1:1', '3:4', '4:3', '3:2', '2:3', '9:16', '16:9', '4:7'],
			resolution_tiers: ['1k', '2k', '4k'],
			step: 16
		},
		supports_mask: true
	};
	const MODEL_ID_HTML_PATTERN = '[A-Za-z0-9][A-Za-z0-9._:\\/\\-]{0,254}';

	let me: MeResponse | null = $state(null);
		let settings: Settings = $state({ ...EMPTY_SETTINGS });
		let integrationAddresses: IntegrationAddresses = $state({
			availability: 'unknown',
			candidate_phase: 'none',
			candidate_version: 0,
			current_revision: null,
			new_api_public_url: '',
			new_api_web_url: '',
			new_api_worker_url: ''
		});
	let ssoConfigured = $state(false);
	let models: Model[] = $state([]);
	let catalogVersion = $state(0);
	let modelDrafts: Record<string, ModelDraft> = $state({});
	let newModel: NewModelDraft = $state(emptyNewModelDraft());
	let showCreateModel = $state(false);
	let quotaUserId = $state('');
	let quotaMode = $state<'fixed' | 'inherit' | 'unlimited'>('inherit');
	let quotaBytes = $state(0);
	let quotaResult: QuotaResponse | null = $state(null);
	let loading = $state(true);
		let savingSettings = $state(false);
		let savingIntegration = $state(false);
	let savingModel = $state<string | null>(null);
	let creatingModel = $state(false);
	let loadingQuota = $state(false);
	let savingQuota = $state(false);
	let error = $state('');
	let success = $state('');
	let quotaError = $state('');
	let modelError = $state('');
	let modelSuccess = $state('');

	const currentUser = $derived.by(() => (me === null ? null : me.user));
	const isAdmin = $derived(Boolean(currentUser && currentUser.role >= 10));
	const isSuperAdmin = $derived(currentUser !== null && currentUser.role === 100);

	function apiErrorMessage(payload: unknown, fallback: string): string {
		if (payload && typeof payload === 'object' && 'error' in payload) {
			const apiError = (payload as ApiErrorPayload).error;
			if (apiError?.message) return apiError.message;
		}
		return fallback;
	}

	async function requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
		const response = await fetch(path, {
			...init,
			cache: 'no-store',
			headers: { Accept: 'application/json', ...(init.headers ?? {}) }
		});
		let payload: unknown;
		try {
			payload = await response.json();
		} catch {
			if (!response.ok) throw new Error(`请求失败（${response.status}）。`);
			throw new Error('服务返回了无效响应。');
		}
		if (!response.ok) throw new Error(apiErrorMessage(payload, `请求失败（${response.status}）。`));
		return payload as T;
	}

	function writeJson(value: unknown): string {
		return JSON.stringify(value, null, 2);
	}

	function emptyNewModelDraft(): NewModelDraft {
		return {
			capabilities: writeJson(DEFAULT_MODEL_CAPABILITIES),
			display_name: '',
			enabled: false,
			model_id: '',
			reservation_bytes_per_output: 52_428_800
		};
	}

	function draftFromModel(model: Model): ModelDraft {
		return {
			capabilities: writeJson(model.capabilities),
			display_name: model.display_name,
			enabled: model.enabled,
			reservation_bytes_per_output: model.reservation_bytes_per_output
		};
	}

	function parseCapabilities(value: string): Record<string, unknown> {
		try {
			const parsed = JSON.parse(value) as unknown;
			if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
			return parsed as Record<string, unknown>;
		} catch {
			throw new Error('模型能力必须是有效的 JSON 对象。');
		}
	}

	function formatBytes(value: number | null): string {
		if (value === null) return '无限制';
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

	function headers(): HeadersInit {
		return {
			'Content-Type': 'application/json',
			Origin: window.location.origin,
			'X-CSRF-Token': me?.csrf_token ?? ''
		};
	}

	function resetNotice(): void {
		error = '';
		success = '';
	}

	async function loadAdmin(): Promise<void> {
		loading = true;
		resetNotice();
		try {
			me = await requestJson<MeResponse>('/api/v1/me');
			if (!isAdmin) throw new Error('当前账户没有管理权限。');
			const [settingsResponse, modelsResponse] = await Promise.all([
				requestJson<SettingsResponse>('/api/v1/admin/settings'),
				requestJson<ModelCatalogResponse>('/api/v1/admin/models')
			]);
			settings = { ...EMPTY_SETTINGS, ...settingsResponse.settings };
				ssoConfigured = settingsResponse.sso?.hmac_configured ?? false;
				models = modelsResponse.models;
				catalogVersion = modelsResponse.catalog_version;
				if (currentUser?.role === 100) {
					integrationAddresses = await requestJson<IntegrationAddresses>(
						'/api/v1/admin/integration/addresses'
					);
				}
			modelDrafts = Object.fromEntries(
				models.map((model) => [
					model.model_id,
					draftFromModel(model)
				])
			);
		} catch (caught) {
			error = caught instanceof Error ? caught.message : '管理数据暂时不可用。';
		} finally {
			loading = false;
		}
	}

	onMount(() => {
		void loadAdmin();
	});

	async function saveSettings(): Promise<void> {
		if (!me || !isAdmin) return;
		resetNotice();
		savingSettings = true;
		try {
			const patch: Record<string, unknown> = {
				default_quota_bytes: settings.default_quota_bytes,
				generation_service_paused: settings.generation_service_paused,
				max_outputs_per_job: settings.max_outputs_per_job,
				per_user_queued_limit: settings.per_user_queued_limit,
				per_user_running_limit: settings.per_user_running_limit,
				retention_days: settings.retention_days,
				workbench_show_custom_dimensions: settings.workbench_show_custom_dimensions,
				workbench_show_quality: settings.workbench_show_quality,
				workbench_show_resolution: settings.workbench_show_resolution,
				worker_concurrency: settings.worker_concurrency
			};
			const result = await requestJson<SettingsResponse>('/api/v1/admin/settings', {
				body: JSON.stringify(patch),
				headers: headers(),
				method: 'PATCH'
			});
			settings = { ...settings, ...result.settings };
			ssoConfigured = result.sso?.hmac_configured ?? ssoConfigured;
			success = '基础设置已保存。';
		} catch (caught) {
			error = caught instanceof Error ? caught.message : '基础设置保存失败。';
		} finally {
			savingSettings = false;
		}
	}

	async function saveIntegrationAddresses(): Promise<void> {
		if (!me || !isSuperAdmin || savingIntegration) return;
		resetNotice();
		savingIntegration = true;
		try {
			integrationAddresses = await requestJson<IntegrationAddresses>(
				'/api/v1/admin/integration/addresses',
				{
					body: JSON.stringify({
						expected_candidate_version: integrationAddresses.candidate_version,
						new_api_public_url: integrationAddresses.new_api_public_url,
						new_api_web_url: integrationAddresses.new_api_web_url,
						new_api_worker_url: integrationAddresses.new_api_worker_url
					}),
					headers: headers(),
					method: 'PUT'
				}
			);
			success = 'New API 地址草稿已保存。';
		} catch (caught) {
			error = caught instanceof Error ? caught.message : 'New API 地址保存失败。';
		} finally {
			savingIntegration = false;
		}
	}

	function updateDraft(modelId: string, field: keyof ModelDraft, value: string | boolean | number): void {
		const current = modelDrafts[modelId];
		if (!current) return;
		modelDrafts[modelId] = { ...current, [field]: value } as ModelDraft;
	}

	function cancelCreateModel(): void {
		showCreateModel = false;
		newModel = emptyNewModelDraft();
		modelError = '';
		modelSuccess = '';
	}

	function submitCreateModel(event: SubmitEvent): void {
		event.preventDefault();
		void createModel();
	}

	async function createModel(): Promise<void> {
		if (!me || !isAdmin || creatingModel) return;
		modelError = '';
		modelSuccess = '';
		creatingModel = true;
		try {
			const result = await requestJson<ModelWriteResponse>('/api/v1/admin/models', {
				body: JSON.stringify({
					capabilities: parseCapabilities(newModel.capabilities),
					display_name: newModel.display_name,
					enabled: newModel.enabled,
					expected_catalog_version: catalogVersion,
					model_id: newModel.model_id,
					reservation_bytes_per_output: newModel.reservation_bytes_per_output
				}),
				headers: headers(),
				method: 'POST'
			});
			catalogVersion = result.catalog_version;
			models = [...models, result.model].sort((left, right) => left.model_id.localeCompare(right.model_id));
			modelDrafts[result.model.model_id] = draftFromModel(result.model);
			showCreateModel = false;
			newModel = emptyNewModelDraft();
			modelSuccess = '模型已创建。';
		} catch (caught) {
			modelError = caught instanceof Error ? caught.message : '模型创建失败。';
		} finally {
			creatingModel = false;
		}
	}

	async function saveModel(modelId: string): Promise<void> {
		const draft = modelDrafts[modelId];
		if (!draft) return;
		modelError = '';
		modelSuccess = '';
		savingModel = modelId;
		try {
			const result = await requestJson<ModelWriteResponse>(`/api/v1/admin/models/${encodeURIComponent(modelId)}`, {
				body: JSON.stringify({
					capabilities: parseCapabilities(draft.capabilities),
					display_name: draft.display_name,
					enabled: draft.enabled,
					expected_catalog_version: catalogVersion,
					reservation_bytes_per_output: draft.reservation_bytes_per_output
				}),
				headers: headers(),
				method: 'PATCH'
			});
			catalogVersion = result.catalog_version;
			models = models.map((model) => (model.model_id === modelId ? result.model : model));
			modelDrafts[modelId] = draftFromModel(result.model);
			modelSuccess = '模型配置已保存。';
		} catch (caught) {
			modelError = caught instanceof Error ? caught.message : '模型配置保存失败。';
		} finally {
			savingModel = null;
		}
	}

	async function loadQuota(): Promise<void> {
		quotaError = '';
		quotaResult = null;
		if (!quotaUserId.trim()) {
			quotaError = '请输入用户 UUID。';
			return;
		}
		loadingQuota = true;
		try {
			quotaResult = await requestJson<QuotaResponse>(`/api/v1/admin/users/${encodeURIComponent(quotaUserId.trim())}/quota`);
			quotaMode = quotaResult.quota.mode;
			quotaBytes = quotaResult.quota.quota_bytes ?? quotaResult.quota.effective_quota_bytes ?? 0;
		} catch (caught) {
			quotaError = caught instanceof Error ? caught.message : '用户配额读取失败。';
		} finally {
			loadingQuota = false;
		}
	}

	async function saveQuota(): Promise<void> {
		if (!me || !quotaUserId.trim()) return;
		quotaError = '';
		savingQuota = true;
		try {
			const patch: Record<string, unknown> = { mode: quotaMode };
			if (quotaMode === 'fixed') patch.quota_bytes = quotaBytes;
			quotaResult = await requestJson<QuotaResponse>(`/api/v1/admin/users/${encodeURIComponent(quotaUserId.trim())}/quota`, {
				body: JSON.stringify(patch),
				headers: headers(),
				method: 'PUT'
			});
			quotaBytes = quotaResult.quota.quota_bytes ?? quotaResult.quota.effective_quota_bytes ?? 0;
			quotaError = '用户配额已保存。';
		} catch (caught) {
			quotaError = caught instanceof Error ? caught.message : '用户配额保存失败。';
		} finally {
			savingQuota = false;
		}
	}
</script>

<svelte:head>
	<title>管理控制台 | 文生图</title>
	<meta name="description" content="管理文生图服务设置、模型能力和用户存储配额。" />
</svelte:head>

<section class="admin-page" aria-labelledby="admin-page-title">
	<aside class="admin-service-sidebar" aria-label="管理模块">
		<div class="admin-service-intro"><span>NOEMA</span><strong>服务目录</strong></div>
		<nav>
			<a href="#settings-title" class="active"><span class="admin-service-icon"><Settings2 size={16} /></span><span><strong>运行策略</strong><small>配额、并发与连接</small></span></a>
			<a href="#models-title"><span class="admin-service-icon"><SlidersHorizontal size={16} /></span><span><strong>模型目录</strong><small>{models.length} 个模型</small></span></a>
			<a href="#quota-title"><span class="admin-service-icon"><UsersRound size={16} /></span><span><strong>用户配额</strong><small>单用户覆盖策略</small></span></a>
		</nav>
		<div class="admin-service-footer"><span class="status-dot status-ready"></span><span>服务配置可用</span></div>
	</aside>
	<div class="admin-editor-scroll">
	<div class="admin-editor">
	<header class="admin-page-heading">
		<div>
			<p class="section-kicker">管理控制台 / PLATFORM</p>
			<h1 id="admin-page-title">服务配置</h1>
			<p>维护生成策略、模型能力和用户存储配额。</p>
		</div>
		<button class="icon-button" type="button" onclick={() => void loadAdmin()} disabled={loading} aria-label="刷新管理数据" title="刷新">
			<RefreshCw class={loading ? 'status-spin' : undefined} aria-hidden="true" size={17} />
		</button>
	</header>

	{#if loading}
		<div class="admin-state" role="status"><LoaderCircle class="status-spin" aria-hidden="true" size={18} />正在读取管理数据</div>
	{:else if !me || !isAdmin}
		<div class="admin-state admin-state-error" role="alert"><ShieldCheck aria-hidden="true" size={18} /><span>{error || '当前账户没有管理权限。'}</span></div>
	{:else}
		{#if error}<div class="admin-alert admin-alert-error" role="alert"><AlertTriangle aria-hidden="true" size={17} />{error}</div>{/if}
		{#if success}<div class="admin-alert admin-alert-success" role="status"><CheckCircle2 aria-hidden="true" size={17} />{success}</div>{/if}

		<section class="admin-section" aria-labelledby="settings-title">
			<header class="admin-section-header"><div class="admin-section-title"><Settings2 aria-hidden="true" size={18} /><div><h2 id="settings-title">基础设置</h2><p>调整任务容量、保留策略、执行并发和工作台显示。</p></div></div><button class="primary-button admin-save-button" type="button" onclick={() => void saveSettings()} disabled={savingSettings}><Save aria-hidden="true" size={16} />{savingSettings ? '保存中…' : '保存设置'}</button></header>
			<div class="admin-form-grid">
				<div class="admin-field"><label for="default-quota">全局默认配额（字节）</label><input id="default-quota" type="number" min="0" max="9007199254740991" step="1" bind:value={settings.default_quota_bytes} /><small>{formatBytes(settings.default_quota_bytes)}</small></div>
				<div class="admin-field"><label for="retention-days">结果保留天数</label><input id="retention-days" type="number" min="0" max="36500" step="1" bind:value={settings.retention_days} /><small>0 表示永久保留。</small></div>
				<div class="admin-field"><label for="running-limit">每用户执行中上限</label><input id="running-limit" type="number" min="0" step="1" bind:value={settings.per_user_running_limit} /></div>
				<div class="admin-field"><label for="queued-limit">每用户排队上限</label><input id="queued-limit" type="number" min="0" step="1" bind:value={settings.per_user_queued_limit} /></div>
				<div class="admin-field"><label for="worker-concurrency">Worker 并发数</label><input id="worker-concurrency" type="number" min="1" step="1" bind:value={settings.worker_concurrency} /></div>
				<div class="admin-field"><label for="max-outputs">单任务最多输出张数</label><input id="max-outputs" type="number" min="1" max="10" step="1" bind:value={settings.max_outputs_per_job} /></div>
				<label class="admin-toggle" for="show-quality"><input id="show-quality" type="checkbox" bind:checked={settings.workbench_show_quality} /><span><strong>显示生成质量</strong><small>关闭后新任务不传递 quality。</small></span></label>
				<label class="admin-toggle" for="show-resolution"><input id="show-resolution" type="checkbox" bind:checked={settings.workbench_show_resolution} /><span><strong>显示分辨率档位</strong><small>关闭后比例使用模型默认分辨率档位。</small></span></label>
				<label class="admin-toggle" for="show-custom-dimensions"><input id="show-custom-dimensions" type="checkbox" bind:checked={settings.workbench_show_custom_dimensions} /><span><strong>显示自定义宽高</strong><small>关闭后用户不能输入自定义尺寸。</small></span></label>
				<label class="admin-toggle" for="service-paused"><input id="service-paused" type="checkbox" bind:checked={settings.generation_service_paused} /><span><strong>暂停新生成任务</strong><small>暂停时保留登录、历史和管理能力。</small></span></label>
			</div>

				{#if isSuperAdmin}
					<div class="admin-subsection" aria-labelledby="new-api-title">
						<div class="admin-subsection-heading"><Server aria-hidden="true" size={17} /><div><h3 id="new-api-title">New API 地址</h3><p>候选版本 {integrationAddresses.candidate_version} · 当前 revision {integrationAddresses.current_revision ?? '无'}</p></div><span class:admin-status-ok={ssoConfigured} class="admin-status"><span class="status-dot" class:status-ready={ssoConfigured}></span>{integrationAddresses.availability}</span></div>
						<div class="admin-form-grid"><div class="admin-field"><label for="public-url">New API 公网地址</label><input id="public-url" type="url" placeholder="https://api.example.com" bind:value={integrationAddresses.new_api_public_url} /></div><div class="admin-field"><label for="web-url">New API Web 服务地址</label><input id="web-url" type="url" placeholder="http://172.18.0.2:3000" bind:value={integrationAddresses.new_api_web_url} /></div><div class="admin-field"><label for="worker-url">New API Worker 服务地址</label><input id="worker-url" type="url" placeholder="http://172.18.0.2:3000" bind:value={integrationAddresses.new_api_worker_url} /></div></div>
						<div class="model-row-actions"><button class="secondary-button" type="button" onclick={() => void saveIntegrationAddresses()} disabled={savingIntegration}><Save aria-hidden="true" size={15} />{savingIntegration ? '保存中…' : '保存地址草稿'}</button></div>
					</div>
			{/if}
		</section>

		<section class="admin-section" aria-labelledby="models-title">
			<header class="admin-section-header"><div class="admin-section-title"><SlidersHorizontal aria-hidden="true" size={18} /><div><h2 id="models-title">模型能力目录</h2><p>目录版本 {catalogVersion} · 控制模型是否开放，并维护上游参数白名单。</p></div></div><div class="model-catalog-actions">{#if modelSuccess}<span class="admin-inline-message" role="status">{modelSuccess}</span>{/if}{#if modelError}<span class="admin-inline-message admin-inline-error" role="alert">{modelError}</span>{/if}<button class="secondary-button" type="button" onclick={() => (showCreateModel = true)} disabled={showCreateModel || creatingModel}><Plus aria-hidden="true" size={15} />新增模型</button></div></header>
			{#if showCreateModel}<form class="model-row model-create-row" onsubmit={submitCreateModel}><div class="model-row-heading"><div><p class="model-id">新增模型</p><p class="model-updated">新模型默认停用，确认能力后再开放。</p></div><button class="icon-button" type="button" onclick={cancelCreateModel} aria-label="取消新增模型" title="取消"><X aria-hidden="true" size={16} /></button></div><div class="admin-form-grid admin-form-grid-model"><div class="admin-field"><label for="new-model-id">模型 ID</label><input id="new-model-id" bind:value={newModel.model_id} required maxlength="255" pattern={MODEL_ID_HTML_PATTERN} autocomplete="off" placeholder="gpt-image-2" /></div><div class="admin-field"><label for="new-model-name">显示名称</label><input id="new-model-name" bind:value={newModel.display_name} required maxlength="255" autocomplete="off" placeholder="GPT Image 2" /></div><div class="admin-field"><label for="new-model-reservation">单张预留字节</label><input id="new-model-reservation" bind:value={newModel.reservation_bytes_per_output} type="number" min="0" max="9007199254740991" step="1" required /><small>{formatBytes(newModel.reservation_bytes_per_output)}</small></div><label class="admin-toggle model-toggle" for="new-model-enabled"><input id="new-model-enabled" type="checkbox" bind:checked={newModel.enabled} /><span><strong>创建后开放</strong><small>建议完成能力确认后再开启。</small></span></label><div class="admin-field admin-field-wide"><label for="new-model-capabilities">能力 JSON</label><textarea id="new-model-capabilities" rows="8" bind:value={newModel.capabilities} required></textarea></div></div><div class="model-row-actions"><button class="primary-button" type="submit" disabled={creatingModel}><Save aria-hidden="true" size={15} />{creatingModel ? '创建中…' : '创建模型'}</button></div></form>{/if}
			{#if models.length === 0}<p class="admin-empty">暂无模型能力记录，请手动新增或从 New API 同步。</p>{:else}<div class="model-list">{#each models as model (model.model_id)}{@const draft = modelDrafts[model.model_id]}<article class="model-row"><div class="model-row-heading"><div><p class="model-id">{model.model_id}</p><p class="model-updated">更新于 {new Date(model.updated_at).toLocaleString()}</p></div><label class="admin-toggle model-toggle" for={`model-enabled-${model.model_id}`}><input id={`model-enabled-${model.model_id}`} type="checkbox" checked={draft?.enabled ?? model.enabled} onchange={(event) => updateDraft(model.model_id, 'enabled', (event.currentTarget as HTMLInputElement).checked)} /><span><strong>开放</strong></span></label></div>{#if draft}<div class="admin-form-grid admin-form-grid-model"><div class="admin-field"><label for={`model-name-${model.model_id}`}>显示名称</label><input id={`model-name-${model.model_id}`} value={draft.display_name} oninput={(event) => updateDraft(model.model_id, 'display_name', (event.currentTarget as HTMLInputElement).value)} /></div><div class="admin-field"><label for={`model-reservation-${model.model_id}`}>单张预留字节</label><input id={`model-reservation-${model.model_id}`} type="number" min="0" max="9007199254740991" step="1" value={draft.reservation_bytes_per_output} oninput={(event) => updateDraft(model.model_id, 'reservation_bytes_per_output', Number((event.currentTarget as HTMLInputElement).value))} /><small>{formatBytes(draft.reservation_bytes_per_output)}</small></div><div class="admin-field admin-field-wide"><label for={`model-capabilities-${model.model_id}`}>能力 JSON</label><textarea id={`model-capabilities-${model.model_id}`} rows="8" value={draft.capabilities} oninput={(event) => updateDraft(model.model_id, 'capabilities', (event.currentTarget as HTMLTextAreaElement).value)}></textarea></div></div><div class="model-row-actions"><button class="secondary-button" type="button" onclick={() => void saveModel(model.model_id)} disabled={savingModel === model.model_id}><Save aria-hidden="true" size={15} />{savingModel === model.model_id ? '保存中…' : '保存模型'}</button></div>{/if}</article>{/each}</div>{/if}
		</section>

		<section class="admin-section" aria-labelledby="quota-title">
			<header class="admin-section-header"><div class="admin-section-title"><Database aria-hidden="true" size={18} /><div><h2 id="quota-title">用户配额覆盖</h2><p>按用户 UUID 查询并设置继承、固定或无限制配额。</p></div></div></header>
			<div class="quota-lookup"><div class="admin-field"><label for="quota-user-id">用户 UUID</label><input id="quota-user-id" type="text" inputmode="text" autocomplete="off" placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" bind:value={quotaUserId} /></div><button class="secondary-button quota-search-button" type="button" onclick={() => void loadQuota()} disabled={loadingQuota}><Search aria-hidden="true" size={15} />{loadingQuota ? '查询中…' : '查询配额'}</button></div>
			{#if quotaError}<p class="admin-inline-message" class:admin-inline-error={quotaError.includes('失败') || quotaError.includes('请输入')} role="status">{quotaError}</p>{/if}
			{#if quotaResult}<div class="quota-result"><div class="quota-user"><UserRound aria-hidden="true" size={17} /><div><strong>{quotaResult.user.username}</strong><span>{quotaResult.user.id} · New API 用户 {quotaResult.user.new_api_user_id}</span></div></div><div class="quota-stats"><span>已用 {formatBytes(quotaResult.quota.result_bytes)}</span><span>临时 {formatBytes(quotaResult.quota.temporary_bytes)}</span><span>预留 {formatBytes(quotaResult.quota.reserved_bytes)}</span><strong class:quota-over={quotaResult.quota.over_quota}>{quotaResult.quota.over_quota ? '已超额' : `有效配额 ${formatBytes(quotaResult.quota.effective_quota_bytes)}`}</strong></div><div class="quota-edit"><div class="admin-field"><label for="quota-mode">配额模式</label><select id="quota-mode" bind:value={quotaMode}><option value="inherit">继承全局默认</option><option value="fixed">固定字节数</option><option value="unlimited">无限制</option></select></div>{#if quotaMode === 'fixed'}<div class="admin-field"><label for="quota-bytes">固定配额（字节）</label><input id="quota-bytes" type="number" min="0" max="9007199254740991" step="1" bind:value={quotaBytes} /><small>{formatBytes(quotaBytes)}</small></div>{/if}<button class="secondary-button quota-save-button" type="button" onclick={() => void saveQuota()} disabled={savingQuota}><Save aria-hidden="true" size={15} />{savingQuota ? '保存中…' : '保存配额'}</button></div></div>{/if}
		</section>
	{/if}
	</div>
	</div>
</section>
