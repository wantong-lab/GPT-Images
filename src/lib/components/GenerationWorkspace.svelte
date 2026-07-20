<script lang="ts">
	import { resolve } from '$app/paths';
	import { onMount, tick } from 'svelte';
	import {
		AlertTriangle,
		Download,
		ImagePlus,
		LoaderCircle,
		RefreshCw,
		SlidersHorizontal,
		Trash2,
		Upload,
		WandSparkles,
		X
	} from '@lucide/svelte';
	import ServiceStatus from '$lib/components/ServiceStatus.svelte';
	import { readApiJson } from '$lib/api-json';
	import {
		applyImageSizeToPrompt,
		isArbitraryImageSizePolicy,
		isImageSizeAllowedByPolicy,
		parseConcreteImageSize,
		resolveResolutionSize,
		type ArbitraryImageSizePolicy,
		type ImageAspectRatioId,
		type ResolutionTierId
	} from '$lib/image-size';

	type ConversationRequest = { conversationId: string; version: number };

	interface Props {
		conversationRequest?: ConversationRequest | null;
		mobilePanel?: 'history' | 'create' | 'settings';
		newSessionVersion?: number;
		onconversationchange?: (conversationId: string | null) => void;
	}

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
		storage: {
			quota_bytes: number | null;
			reserved_bytes: number;
			temporary_bytes: number;
			used_bytes: number;
			unlimited: boolean;
		};
		user: { username: string; role: number };
	};
	type WorkbenchSettings = {
		workbench_show_custom_dimensions: boolean;
		workbench_show_quality: boolean;
		workbench_show_resolution: boolean;
	};
	type Job = {
		conversation_id?: string;
		created_at?: string;
		id: string;
		status: string;
		image_count?: number;
		error?: { message?: string } | null;
		images?: Array<{
			height?: number;
			id: string;
			mime_type: string;
			position?: number;
			width?: number;
		}>;
		model?: string;
		params?: Record<string, unknown> | null;
		prompt?: string | null;
		requested_outputs?: number;
		token_id?: number;
	};
	type ReferenceItem = {
		file: File;
		previewUrl: string;
		sourceImageId?: string;
		title: string;
	};

	let {
		conversationRequest = null,
		mobilePanel = 'create',
		newSessionVersion = 0,
		onconversationchange = () => undefined
	}: Props = $props();
	const DEFAULT_WORKBENCH_SETTINGS: WorkbenchSettings = {
		workbench_show_custom_dimensions: false,
		workbench_show_quality: false,
		workbench_show_resolution: false
	};
	let me: Me | null = $state(null);
	let workbenchSettings: WorkbenchSettings = $state({ ...DEFAULT_WORKBENCH_SETTINGS });
	let tokens: Token[] = $state([]);
	let models: Model[] = $state([]);
	let selectedTokenId = $state('');
	let selectedModel = $state('');
	let prompt = $state('');
	let n = $state(1);
	let size = $state('1024x1024');
	let customWidth = $state(1024);
	let customHeight = $state(1024);
	let sizeError = $state('');
	let resolutionTier: ResolutionTierId = $state('1k');
	let aspectRatio: ImageAspectRatioId | 'custom' = $state('1:1');
	let customSizeActive = $state(false);
	let quality = $state('high');
	let outputFormat = $state('png');
	let outputCompression = $state(100);
	let inputFidelity = $state('high');
	let references: ReferenceItem[] = $state([]);
	let mask: File | null = $state(null);
	let busy = $state(false);
	let actionBusy = $state<'edit' | 'open' | 'regenerate' | ''>('');
	let loading = $state(true);
	let message = $state('');
	let error = $state('');
	let activeConversationId: string | null = $state(null);
	let conversationJobs: Job[] = $state([]);
	let fileInput: HTMLInputElement;
	let maskInput: HTMLInputElement;
	let messagesContainer: HTMLDivElement;
	let promptInput: HTMLTextAreaElement;
	let pollTimer: ReturnType<typeof setTimeout> | undefined;
	let appliedSessionVersion = $state(0);
	let appliedConversationRequestVersion = $state(0);
	let jobLoadVersion = 0;
	let activePollingConversationId = '';

	const selectedCapabilities = $derived(
		models.find((model) => model.id === selectedModel)?.capabilities as
			| Record<string, unknown>
			| undefined
	);
	const selectedModelName = $derived(
		models.find((model) => model.id === selectedModel)?.display_name ?? selectedModel
	);
	const sizes = $derived(
		Array.isArray(selectedCapabilities?.size) ? (selectedCapabilities.size as string[]) : []
	);
	const sizePolicy = $derived.by(() => {
		const candidate = selectedCapabilities?.size_policy;
		return isArbitraryImageSizePolicy(candidate) ? candidate : null;
	});
	const resolutionTiers = $derived(sizePolicy?.resolution_tiers ?? []);
	const presetRatios = $derived(sizePolicy?.preset_ratios ?? []);
	const qualityOptions = $derived(
		Array.isArray(selectedCapabilities?.quality)
			? (selectedCapabilities.quality as string[])
			: []
	);
	const formatOptions = $derived(
		Array.isArray(selectedCapabilities?.output_format)
			? (selectedCapabilities.output_format as string[])
			: []
	);
	const inputFidelityOptions = $derived(
		Array.isArray(selectedCapabilities?.input_fidelity)
			? (selectedCapabilities.input_fidelity as string[])
			: []
	);
	const compressionCapability = $derived.by(() => {
		const candidate = selectedCapabilities?.output_compression;
		if (!candidate || typeof candidate !== 'object') return null;
		const value = candidate as Record<string, unknown>;
		if (
			typeof value.default !== 'number' ||
			typeof value.min !== 'number' ||
			typeof value.max !== 'number' ||
			typeof value.step !== 'number'
		) {
			return null;
		}
		return {
			default: value.default,
			max: value.max,
			min: value.min,
			step: value.step
		};
	});
	const maxOutputs = $derived(
		typeof (selectedCapabilities?.n as { max?: unknown } | undefined)?.max === 'number'
			? Number((selectedCapabilities?.n as { max: number }).max)
			: 1
	);
	const minOutputs = $derived(
		typeof (selectedCapabilities?.n as { min?: unknown } | undefined)?.min === 'number'
			? Number((selectedCapabilities?.n as { min: number }).min)
			: 1
	);
	const maxReferenceImages = $derived(
		typeof selectedCapabilities?.max_reference_images === 'number'
			? Math.max(0, Math.min(10, selectedCapabilities.max_reference_images))
			: 10
	);
	const supportsMask = $derived(selectedCapabilities?.supports_mask === true);
	const supportsEditing = $derived(
		Array.isArray(selectedCapabilities?.modes) && selectedCapabilities.modes.includes('edit')
	);
	const canReferenceGenerated = $derived(
		models.some(
			(model) =>
				Array.isArray(model.capabilities.modes) &&
				model.capabilities.modes.includes('edit') &&
				typeof model.capabilities.max_reference_images === 'number' &&
				model.capabilities.max_reference_images > 0
		)
	);
	const supportsCompression = $derived(
		compressionCapability !== null && ['jpeg', 'webp'].includes(outputFormat)
	);
	const storage = $derived.by(() => (me === null ? null : me.storage));
	const quotaUsed = $derived(
		storage ? storage.used_bytes + storage.temporary_bytes + storage.reserved_bytes : 0
	);
	const quotaRemaining = $derived(
		!storage || storage.unlimited || storage.quota_bytes === null
			? null
			: Math.max(0, storage.quota_bytes - quotaUsed)
	);
	const quotaPercent = $derived(
		!storage || storage.unlimited || !storage.quota_bytes
			? 0
			: Math.min(100, (quotaUsed / storage.quota_bytes) * 100)
	);
	const overQuota = $derived(
		Boolean(
			storage &&
				!storage.unlimited &&
				storage.quota_bytes !== null &&
				quotaUsed >= storage.quota_bytes
		)
	);
	const canEdit = $derived(references.length > 0);

	$effect(() => {
		if (newSessionVersion === appliedSessionVersion) return;
		appliedSessionVersion = newSessionVersion;
		prompt = '';
		jobLoadVersion += 1;
		stopJobPolling();
		replaceReferences([]);
		mask = null;
		activeConversationId = null;
		conversationJobs = [];
		message = '';
		error = '';
		onconversationchange(null);
	});

	$effect(() => {
		if (
			!conversationRequest ||
			conversationRequest.version === appliedConversationRequestVersion
		) {
			return;
		}
		appliedConversationRequestVersion = conversationRequest.version;
		void loadConversationIntoWorkspace(conversationRequest.conversationId);
	});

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

	function qualityLabel(value: string): string {
		return (
			({
				auto: '自动',
				low: '快速',
				medium: '均衡',
				high: '精细',
				standard: '标准',
				hd: '高清'
			} as Record<string, string>)[
				value
			] ?? value
		);
	}

	function formatLabel(value: string): string {
		return value === 'jpeg' ? 'JPG' : value.toUpperCase();
	}

	function mimeFormatLabel(mimeType: string, fallbackFormat = ''): string {
		return (
			({ 'image/jpeg': 'JPG', 'image/png': 'PNG', 'image/webp': 'WEBP' } as Record<string, string>)[
				mimeType
			] ?? formatLabel(fallbackFormat || 'default')
		);
	}

	function greatestCommonDivisor(left: number, right: number): number {
		let first = Math.abs(left);
		let second = Math.abs(right);
		while (second > 0) [first, second] = [second, first % second];
		return first || 1;
	}

	function sizeRatioLabel(value: string): string {
		if (value === 'auto') return '不指定';
		const match = /^(\d{2,4})x(\d{2,4})$/.exec(value);
		if (!match) return value;
		const width = Number(match[1]);
		const height = Number(match[2]);
		const divisor = greatestCommonDivisor(width, height);
		return `${width / divisor}:${height / divisor}`;
	}

	function syncCustomSize(value: string): void {
		const parsed = parseConcreteImageSize(value);
		if (!parsed) return;
		customWidth = parsed.width;
		customHeight = parsed.height;
	}

	function syncPresetForSize(
		value: string,
		policy: ArbitraryImageSizePolicy | null = sizePolicy
	): void {
		if (!policy) return;
		if (value === '' || value === 'auto') {
			aspectRatio = 'auto';
			customSizeActive = false;
			return;
		}
		for (const tier of policy.resolution_tiers) {
			for (const ratio of policy.preset_ratios) {
				if (ratio !== 'auto' && resolveResolutionSize(tier, ratio, policy) === value) {
					resolutionTier = tier;
					aspectRatio = ratio;
					customSizeActive = false;
					return;
				}
			}
		}
		aspectRatio = 'custom';
		customSizeActive = true;
	}

	function chooseSize(
		value: string,
		syncPreset = true,
		policy: ArbitraryImageSizePolicy | null = sizePolicy
	): void {
		size = value;
		sizeError = '';
		syncCustomSize(value);
		if (syncPreset) syncPresetForSize(value, policy);
	}

	function preferredPresetRatio(): ImageAspectRatioId {
		if (!sizePolicy) return 'auto';
		if (sizePolicy.preset_ratios.includes('1:1')) return '1:1';
		return sizePolicy.preset_ratios.find((candidate) => candidate !== 'auto') ?? 'auto';
	}

	function presetSize(ratio: ImageAspectRatioId): string | null {
		if (!sizePolicy || ratio === 'auto') return null;
		return resolveResolutionSize(resolutionTier, ratio, sizePolicy);
	}

	function chooseResolutionTier(value: ResolutionTierId): void {
		resolutionTier = value;
		customSizeActive = false;
		if (!sizePolicy) return;
		const ratio =
			aspectRatio === 'custom' || aspectRatio === 'auto' ? preferredPresetRatio() : aspectRatio;
		if (ratio === 'auto') {
			aspectRatio = 'auto';
			size = '';
			return;
		}
		const candidate = resolveResolutionSize(value, ratio, sizePolicy);
		if (!candidate) {
			sizeError = '当前模型无法组合这个分辨率和比例。';
			return;
		}
		aspectRatio = ratio;
		chooseSize(candidate, false);
	}

	function chooseAspectRatio(value: ImageAspectRatioId): void {
		aspectRatio = value;
		customSizeActive = false;
		sizeError = '';
		if (value === 'auto') {
			size = '';
			return;
		}
		const candidate = presetSize(value);
		if (!candidate) {
			sizeError = '当前模型无法组合这个分辨率和比例。';
			return;
		}
		chooseSize(candidate, false);
	}

	function isSelectedSizeAllowed(value: string): boolean {
		return (
			sizes.includes(value) || Boolean(sizePolicy && isImageSizeAllowedByPolicy(value, sizePolicy))
		);
	}

	function sizePolicyHint(): string {
		if (!sizePolicy) return '';
		const minMegapixels = (sizePolicy.min_pixels / 1_000_000).toFixed(2);
		const maxMegapixels = (sizePolicy.max_pixels / 1_000_000).toFixed(2);
		return `${sizePolicy.min_width}–${sizePolicy.max_width} px · ${sizePolicy.step} px 倍数 · ${minMegapixels}–${maxMegapixels} MP`;
	}

	function confirmCustomSize(): void {
		if (!sizePolicy) return;
		const candidate = `${customWidth}x${customHeight}`;
		if (!isImageSizeAllowedByPolicy(candidate, sizePolicy)) {
			sizeError = `尺寸不符合当前模型限制：${sizePolicyHint()}，宽高比 ${sizePolicy.min_aspect_ratio.toFixed(2)}–${sizePolicy.max_aspect_ratio.toFixed(2)}。`;
			return;
		}
		chooseSize(candidate, false);
		aspectRatio = 'custom';
		customSizeActive = true;
		prompt = applyImageSizeToPrompt(prompt, candidate, sizePolicy);
	}

	function jobStatusLabel(value: string): string {
		return (
			({
				queued: '排队中',
				processing: '生成中',
				succeeded: '已完成',
				failed: '失败',
				uncertain: '待确认',
				cancelled: '已取消'
			} as Record<string, string>)[value] ?? value
		);
	}

	function imageUrl(imageId: string): string {
		return resolve('/api/v1/images/[image_id]/content', { image_id: imageId });
	}

	function extensionForMime(mimeType: string): string {
		return ({ 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' } as Record<string, string>)[
			mimeType
		] ?? 'png';
	}

	function replaceReferences(next: ReferenceItem[]): void {
		for (const reference of references) {
			if (!next.includes(reference)) URL.revokeObjectURL(reference.previewUrl);
		}
		references = next;
		if (references.length === 0) mask = null;
	}

	function replaceConversationJobs(next: Job[]): void {
		conversationJobs = next;
	}

	function upsertConversationJob(job: Job): void {
		const index = conversationJobs.findIndex((candidate) => candidate.id === job.id);
		if (index === -1) {
			replaceConversationJobs([...conversationJobs, job]);
			return;
		}
		const next = [...conversationJobs];
		next[index] = job;
		replaceConversationJobs(next);
	}

	async function scrollConversationToEnd(): Promise<void> {
		await tick();
		if (messagesContainer) messagesContainer.scrollTop = messagesContainer.scrollHeight;
	}

	function stopJobPolling(): void {
		if (pollTimer) clearTimeout(pollTimer);
		pollTimer = undefined;
		activePollingConversationId = '';
	}

	onMount(() => {
		void loadAccount();
		return () => {
			if (pollTimer) clearTimeout(pollTimer);
			for (const reference of references) URL.revokeObjectURL(reference.previewUrl);
		};
	});

	async function api(path: string, init: RequestInit = {}): Promise<Response> {
		return fetch(path, {
			...init,
			cache: 'no-store',
			headers: { Accept: 'application/json', ...(init.headers ?? {}) }
		});
	}

	async function loadAccount(): Promise<void> {
		loading = true;
		error = '';
		try {
			const [accountResponse, workbenchResponse] = await Promise.all([
				api('/api/v1/me'),
				api('/api/v1/workbench/settings')
			]);
			if (!accountResponse.ok) throw new Error('请先从 New API 登录。');
			me = (await accountResponse.json()) as Me;
			if (workbenchResponse.ok) {
				const workbenchPayload = (await workbenchResponse.json()) as {
					settings?: Partial<WorkbenchSettings>;
				};
				workbenchSettings = {
					...DEFAULT_WORKBENCH_SETTINGS,
					...workbenchPayload.settings
				};
			}
			const tokenResponse = await api('/api/v1/tokens');
			if (!tokenResponse.ok) throw new Error('密钥列表暂时不可用。');
			const previousTokenId = selectedTokenId;
			tokens = ((await tokenResponse.json()) as { tokens: Token[] }).tokens.filter(
				(token) => token.status === 'enabled'
			);
			selectedTokenId = tokens.some((token) => String(token.id) === previousTokenId)
				? previousTokenId
				: String(tokens[0]?.id ?? '');
			if (selectedTokenId) await loadModels();
		} catch (caught) {
			error = caught instanceof Error ? caught.message : '账户信息暂时不可用。';
		} finally {
			loading = false;
		}
	}

	async function refreshAccountStorage(): Promise<void> {
		const response = await api('/api/v1/me');
		if (!response.ok) return;
		me = (await response.json()) as Me;
	}

	async function loadModels(): Promise<void> {
		if (!selectedTokenId) return;
		const previousModel = selectedModel;
		const response = await api(`/api/v1/tokens/${selectedTokenId}/models`);
		if (!response.ok) {
			models = [];
			selectedModel = '';
			throw new Error('所选密钥没有可用模型。');
		}
		models = ((await response.json()) as { models: Model[] }).models;
		selectedModel = models.some((model) => model.id === previousModel)
			? previousModel
			: (models[0]?.id ?? '');
		if (models.length === 0) {
			error = '所选密钥没有可用模型，请检查 New API 渠道、分组和模型计费配置。';
			return;
		}
		error = '';
		onModelChange();
	}

	function onTokenChange(): void {
		loading = true;
		error = '';
		models = [];
		selectedModel = '';
		void loadModels().catch(
			(caught) => (error = caught instanceof Error ? caught.message : '模型加载失败。')
		).finally(() => {
			loading = false;
		});
	}

	function onModelChange(): void {
		const model = models.find((candidate) => candidate.id === selectedModel);
		const next = model?.capabilities ?? {};
		const nextSizePolicy = isArbitraryImageSizePolicy(next.size_policy) ? next.size_policy : null;
		if (nextSizePolicy) {
			customSizeActive = false;
			resolutionTier = nextSizePolicy.resolution_tiers[0] ?? '1k';
			chooseSize(nextSizePolicy.default_size, true, nextSizePolicy);
		} else if (Array.isArray(next.size)) {
			customSizeActive = false;
			chooseSize(String(next.size[0] ?? ''), false);
		} else {
			customSizeActive = false;
			size = '';
			sizeError = '';
		}
		if (Array.isArray(next.quality)) quality = String(next.quality[0] ?? '');
		if (Array.isArray(next.output_format)) outputFormat = String(next.output_format[0] ?? '');
		if (Array.isArray(next.input_fidelity)) inputFidelity = String(next.input_fidelity[0] ?? '');
		if (next.output_compression && typeof next.output_compression === 'object') {
			const configured = (next.output_compression as { default?: unknown }).default;
			if (typeof configured === 'number') outputCompression = configured;
		}
		if (next.n && typeof next.n === 'object' && 'default' in next.n) {
			n = Number((next.n as { default: number }).default);
		}
		if (next.supports_mask !== true) mask = null;
		const referenceLimit =
			typeof next.max_reference_images === 'number'
				? Math.max(0, Math.min(10, next.max_reference_images))
				: 10;
		replaceReferences(references.slice(0, referenceLimit));
	}

	function applyJobParams(params: Record<string, unknown> | null | undefined): void {
		if (!params) return;
		if (
			workbenchSettings.workbench_show_quality &&
			typeof params.quality === 'string' &&
			qualityOptions.includes(params.quality)
		) {
			quality = params.quality;
		}
		if (
			workbenchSettings.workbench_show_resolution ||
			workbenchSettings.workbench_show_custom_dimensions
		) {
			if (typeof params.size === 'string' && isSelectedSizeAllowed(params.size)) {
				chooseSize(params.size);
			} else if (params.size === undefined && sizePolicy) {
				aspectRatio = 'auto';
				customSizeActive = false;
				size = '';
				sizeError = '';
			}
		}
		if (
			typeof params.output_format === 'string' &&
			formatOptions.includes(params.output_format)
		) {
			outputFormat = params.output_format;
		}
		if (
			typeof params.output_compression === 'number' &&
			compressionCapability !== null
		) {
			outputCompression = params.output_compression;
		}
		if (
			typeof params.input_fidelity === 'string' &&
			inputFidelityOptions.includes(params.input_fidelity)
		) {
			inputFidelity = params.input_fidelity;
		}
	}

	async function loadConversationIntoWorkspace(conversationId: string): Promise<void> {
		const loadVersion = ++jobLoadVersion;
		actionBusy = 'open';
		error = '';
		message = '';
		stopJobPolling();
		try {
			const response = await api(`/api/v1/conversations/${conversationId}`);
			const payload = await readApiJson<{
				conversation?: { id: string; jobs: Job[] };
				error?: { message?: string };
			}>(response, '会话详情暂时不可用。');
			if (!response.ok || !payload.conversation || payload.conversation.jobs.length === 0) {
				throw new Error(payload.error?.message ?? '会话详情暂时不可用。');
			}
			if (loadVersion !== jobLoadVersion) return;
			const jobs = payload.conversation.jobs;
			const job = jobs.at(-1)!;
			let restoreWarning = '';
			let canRestoreJobModel = typeof job.token_id !== 'number';
			if (typeof job.token_id === 'number') {
				if (tokens.length === 0) {
					const tokenResponse = await api('/api/v1/tokens');
					if (tokenResponse.ok) {
						tokens = ((await tokenResponse.json()) as { tokens: Token[] }).tokens.filter(
							(token) => token.status === 'enabled'
						);
					}
				}
				if (loadVersion !== jobLoadVersion) return;
				const jobTokenId = String(job.token_id);
				if (tokens.some((token) => String(token.id) === jobTokenId)) {
					selectedTokenId = jobTokenId;
					selectedModel = job.model ?? '';
					try {
						await loadModels();
						canRestoreJobModel = true;
					} catch {
						error = '';
						restoreWarning = '最新任务使用的密钥当前无法读取模型，会话内容已恢复。';
					}
				} else {
					restoreWarning = '最新任务使用的密钥已不可用，会话内容仍可查看。';
				}
			}
			if (loadVersion !== jobLoadVersion) return;
			if (job.model && canRestoreJobModel && models.some((model) => model.id === job.model)) {
				selectedModel = job.model;
				onModelChange();
			} else if (job.model && !restoreWarning) {
				restoreWarning = '最新任务使用的模型已不可用，会话内容仍可查看。';
			}
			applyJobParams(job.params);
			n = Math.max(1, Math.min(maxOutputs, job.requested_outputs ?? 1));
			prompt = '';
			replaceReferences([]);
			activeConversationId = payload.conversation.id;
			replaceConversationJobs(jobs);
			void scrollConversationToEnd();
			onconversationchange(payload.conversation.id);
			message =
				restoreWarning ||
				(jobs.some((candidate) => ['queued', 'processing'].includes(candidate.status))
					? '会话中仍有任务正在生成。'
					: '已打开历史会话。');
			if (jobs.some((candidate) => ['queued', 'processing'].includes(candidate.status))) {
				void pollConversation(payload.conversation.id);
			}
		} catch (caught) {
			if (loadVersion === jobLoadVersion) {
				error = caught instanceof Error ? caught.message : '会话详情暂时不可用。';
			}
		} finally {
			if (loadVersion === jobLoadVersion) actionBusy = '';
		}
	}

	async function referenceGeneratedImage(imageId: string, title: string): Promise<void> {
		if (!supportsEditing || maxReferenceImages === 0) {
			const editModel = models.find(
				(model) =>
					Array.isArray(model.capabilities.modes) &&
					model.capabilities.modes.includes('edit') &&
					typeof model.capabilities.max_reference_images === 'number' &&
					model.capabilities.max_reference_images > 0
			);
			if (editModel) {
				selectedModel = editModel.id;
				onModelChange();
			} else {
				error = '当前模型没有启用图片编辑能力，请切换支持编辑的模型。';
				return;
			}
		}
		actionBusy = 'edit';
		error = '';
		message = '';
		try {
			const response = await fetch(imageUrl(imageId), { cache: 'no-store' });
			if (!response.ok) throw new Error('生成图片暂时无法读取。');
			const blob = await response.blob();
			if (blob.size > 10 * 1024 * 1024) {
				throw new Error('这张图片超过 10 MiB 的编辑上传限制，请先下载并压缩后再上传。');
			}
			if (!['image/jpeg', 'image/png', 'image/webp'].includes(blob.type)) {
				throw new Error('这张图片的格式不能作为参考图。');
			}
			const file = new File([blob], `generated-${imageId}.${extensionForMime(blob.type)}`, {
				type: blob.type
			});
			replaceReferences([
				{
					file,
					previewUrl: URL.createObjectURL(file),
					sourceImageId: imageId,
					title
				}
			]);
			mask = null;
			prompt = '';
			message = '已引用生成图片，请输入需要修改的内容。';
			setTimeout(() => promptInput?.focus(), 0);
		} catch (caught) {
			error = caught instanceof Error ? caught.message : '生成图片暂时无法引用。';
		} finally {
			actionBusy = '';
		}
	}

	async function regenerateJob(sourceJob: Job): Promise<void> {
		if (!me || sourceJob.status !== 'succeeded' || !activeConversationId) return;
		actionBusy = 'regenerate';
		error = '';
		message = '';
		try {
			const response = await api(`/api/v1/jobs/${sourceJob.id}/regenerate`, {
				method: 'POST',
				headers: {
					'Idempotency-Key': crypto.randomUUID(),
					'X-CSRF-Token': me.csrf_token,
					Origin: window.location.origin
				}
				});
			const payload = await readApiJson<{
				job?: Job;
				error?: { message?: string };
			}>(response, '重新生成暂时无法提交。');
			if (!response.ok || !payload.job) {
				throw new Error(payload.error?.message ?? '重新生成暂时无法提交。');
			}
			const queuedJob: Job = {
				...payload.job,
				conversation_id: payload.job.conversation_id ?? activeConversationId,
				images: [],
				model: sourceJob.model,
				params: sourceJob.params,
				prompt: sourceJob.prompt,
				requested_outputs: sourceJob.requested_outputs,
				token_id: sourceJob.token_id
			};
			upsertConversationJob(queuedJob);
			void scrollConversationToEnd();
			message = '重新生成任务已进入队列。';
			window.dispatchEvent(new CustomEvent('image-conversations-changed'));
			void pollConversation(activeConversationId);
		} catch (caught) {
			error = caught instanceof Error ? caught.message : '重新生成暂时无法提交。';
		} finally {
			actionBusy = '';
		}
	}

	function addReferenceFiles(selected: File[]): void {
		if (selected.length === 0) return;
		if (!supportsEditing || maxReferenceImages === 0) {
			error = '当前模型不支持参考图片，请切换支持图片编辑的模型。';
			return;
		}
		if (references.length + selected.length > maxReferenceImages) {
			error = `当前模型最多支持 ${maxReferenceImages} 张参考图片。`;
			return;
		}
		for (const file of selected) {
			if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
				error = `${file.name || '剪贴板图片'} 不是支持的 JPG、PNG 或 WEBP 格式。`;
				return;
			}
			if (file.size > 10 * 1024 * 1024) {
				error = `${file.name || '剪贴板图片'} 超过 10 MiB 的上传限制。`;
				return;
			}
		}
		const totalBytes = [...references.map((reference) => reference.file), ...selected].reduce(
			(total, file) => total + file.size,
			0
		);
		if (totalBytes > 50 * 1024 * 1024) {
			error = '参考图片总大小不能超过 50 MiB。';
			return;
		}
		const additions = selected.map((file) => ({
			file,
			previewUrl: URL.createObjectURL(file),
			title: file.name
		}));
		replaceReferences([...references, ...additions]);
		error = '';
		message = `已添加 ${additions.length} 张参考图片。`;
	}

	function addFiles(event: Event, kind: 'reference' | 'mask'): void {
		const input = event.currentTarget as HTMLInputElement;
		const selected = Array.from(input.files ?? []);
		if (kind === 'mask') {
			const candidate = selected[0] ?? null;
			if (candidate && (candidate.type !== 'image/png' || candidate.size > 10 * 1024 * 1024)) {
				error = '蒙版必须是 10 MiB 以内的 PNG 图片。';
				mask = null;
			} else {
				mask = candidate;
			}
		} else {
			addReferenceFiles(selected);
		}
		input.value = '';
	}

	function pasteReferenceImages(event: ClipboardEvent): void {
		const pastedImages = Array.from(event.clipboardData?.items ?? [])
			.filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
			.map((item) => item.getAsFile())
			.filter((file): file is File => file !== null)
			.map((file, index) => {
				const extension = ({
					'image/jpeg': 'jpg',
					'image/png': 'png',
					'image/webp': 'webp'
				} as Record<string, string>)[file.type] ?? 'image';
				return new File([file], `clipboard-${Date.now()}-${index + 1}.${extension}`, {
					lastModified: file.lastModified,
					type: file.type
				});
			});
		if (pastedImages.length === 0) return;
		event.preventDefault();
		addReferenceFiles(pastedImages);
	}

	function removeReference(index: number): void {
		replaceReferences(references.filter((_file, candidate) => candidate !== index));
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
			const conversationId = activeConversationId ?? crypto.randomUUID();
			const form = new FormData();
			const requestPayload = {
				token_id: Number(selectedTokenId),
				prompt: prompt.trim(),
				model: selectedModel,
				n,
				...(workbenchSettings.workbench_show_quality && qualityOptions.includes(quality)
					? { quality }
					: {}),
				...(size &&
					isSelectedSizeAllowed(size) &&
					(sizePolicy !== null || workbenchSettings.workbench_show_resolution)
					? { size }
					: {}),
				...(formatOptions.includes(outputFormat) ? { output_format: outputFormat } : {}),
				...(supportsCompression ? { output_compression: outputCompression } : {}),
				...(references.length > 0 && inputFidelityOptions.includes(inputFidelity)
					? { input_fidelity: inputFidelity }
					: {})
			};
			form.append(
				'request',
				JSON.stringify(requestPayload)
			);
			references.forEach((reference) =>
				form.append('images', reference.file, reference.file.name)
			);
			if (mask) form.append('mask', mask, mask.name);
			const response = await api('/api/v1/jobs', {
				method: 'POST',
				body: form,
				headers: {
					'Idempotency-Key': crypto.randomUUID(),
					'X-Conversation-Id': conversationId,
					'X-CSRF-Token': me.csrf_token,
					Origin: window.location.origin
				}
			});
			const payload = await readApiJson<{
				job?: Job;
				error?: { message?: string };
			}>(response, '任务提交失败。');
			if (!response.ok || !payload.job) {
				throw new Error(payload.error?.message ?? '任务提交失败。');
			}
			const {
				model: submittedModel,
				n: requestedOutputs,
				prompt: submittedPrompt,
				token_id: tokenId,
				...submittedParams
			} = requestPayload;
			const resolvedConversationId = payload.job.conversation_id ?? conversationId;
			activeConversationId = resolvedConversationId;
			upsertConversationJob({
				...payload.job,
				conversation_id: resolvedConversationId,
				images: [],
				model: submittedModel,
				params: submittedParams,
				prompt: submittedPrompt,
				requested_outputs: requestedOutputs,
				token_id: tokenId
			});
			void scrollConversationToEnd();
			prompt = '';
			replaceReferences([]);
			mask = null;
			onconversationchange(resolvedConversationId);
			message = '任务已进入生成队列。';
			window.dispatchEvent(new CustomEvent('image-conversations-changed'));
			void pollConversation(resolvedConversationId);
		} catch (caught) {
			error = caught instanceof Error ? caught.message : '任务提交失败。';
		} finally {
			busy = false;
		}
	}

	async function pollConversation(conversationId: string): Promise<void> {
		if (pollTimer) clearTimeout(pollTimer);
		pollTimer = undefined;
		activePollingConversationId = conversationId;
		try {
			const response = await api(`/api/v1/conversations/${conversationId}`);
			const payload = await readApiJson<{
				conversation?: { id: string; jobs: Job[] };
				error?: { message?: string };
			}>(
				response,
				'会话状态暂时不可用。'
			);
			if (!response.ok || !payload.conversation) {
				throw new Error(payload.error?.message ?? '会话状态暂时不可用。');
			}
			if (activePollingConversationId !== conversationId) return;
			replaceConversationJobs(payload.conversation.jobs);
			const hasActiveJobs = payload.conversation.jobs.some((job) =>
				['queued', 'processing'].includes(job.status)
			);
			if (hasActiveJobs) {
				pollTimer = setTimeout(() => void pollConversation(conversationId), 1_500);
			} else {
				activePollingConversationId = '';
				const failedJob = [...payload.conversation.jobs]
					.reverse()
					.find((job) => job.error?.message);
				if (failedJob?.error?.message) error = failedJob.error.message;
				else message = '图片已生成。';
				window.dispatchEvent(new CustomEvent('image-conversations-changed'));
				await refreshAccountStorage();
			}
		} catch (caught) {
			if (activePollingConversationId === conversationId) {
				activePollingConversationId = '';
				error = caught instanceof Error ? caught.message : '会话状态读取失败。';
			}
		}
	}
</script>

<form
	class="studio-generation"
	onsubmit={(event) => {
		event.preventDefault();
		void submit();
	}}
>
	<fieldset class="studio-generation-grid" disabled={loading || busy || Boolean(actionBusy) || !me}>
		<legend class="sr-only">图片生成工作区</legend>

		<section class="studio-conversation" class:mobile-active={mobilePanel === 'create'}>
			<div class="studio-messages" bind:this={messagesContainer}>
				<div class="studio-message-wrap">
					{#if conversationJobs.length === 0}
						<div class="studio-empty-canvas">
							<span class="studio-empty-mark" aria-hidden="true"><WandSparkles size={24} /></span>
							<p class="studio-eyebrow">NEW CREATION</p>
							<h1>新建图片</h1>
							<p>{selectedModelName || (loading ? '正在同步工作区' : '等待选择可用模型')}</p>
						</div>
					{:else}
						{#each conversationJobs as job (job.id)}
							<article class="studio-message">
								<div class="studio-message-meta"><span>你</span><small>REQUEST</small></div>
								<p class="studio-user-prompt">{job.prompt ?? '提示词已按保留策略清理'}</p>
							</article>

							<article class="studio-message">
								<div class="studio-message-meta"><span>AI</span><small>{jobStatusLabel(job.status)}</small></div>
								<div class="studio-result">
									<div class="studio-result-heading">
										<div>
											<strong>{job.model || selectedModelName || selectedModel}</strong>
											<span>{job.id}</span>
										</div>
										<span class="studio-job-state" class:active={['queued', 'processing'].includes(job.status)}>
											{#if ['queued', 'processing'].includes(job.status)}<LoaderCircle class="status-spin" size={14} />{/if}
											{jobStatusLabel(job.status)}
										</span>
									</div>

									{#if job.status === 'succeeded' && job.images?.length}
										<div class="studio-output-grid">
											{#each job.images as image, index (image.id)}
												<figure class="studio-output-card">
													<div class="studio-output-media">
														<img src={imageUrl(image.id)} alt={`生成图片 ${index + 1}`} />
														<span>#{String(index + 1).padStart(2, '0')}</span>
													</div>
													<div class="studio-output-actions">
														<button
															type="button"
															class:active={references.some((reference) => reference.sourceImageId === image.id)}
															disabled={!canReferenceGenerated || actionBusy === 'edit'}
															onclick={() => void referenceGeneratedImage(image.id, job.prompt ?? '历史生成图片')}
														>
															<ImagePlus aria-hidden="true" size={14} />
															{references.some((reference) => reference.sourceImageId === image.id) ? '已引用此图片' : '引用图片继续编辑'}
														</button>
														<a href={resolve('/api/v1/images/[image_id]/content', { image_id: image.id })} download={`image-${image.id}.${extensionForMime(image.mime_type)}`} title="下载图片">
															<Download aria-hidden="true" size={14} />下载
														</a>
													</div>
													<figcaption>
														<span>{image.width && image.height ? `${image.width} × ${image.height}` : typeof job.params?.size === 'string' ? job.params.size : 'AUTO'} · {mimeFormatLabel(image.mime_type, typeof job.params?.output_format === 'string' ? job.params.output_format : '')}</span>
													</figcaption>
												</figure>
											{/each}
										</div>
										<div class="studio-result-footer">
											<span>{typeof job.params?.quality === 'string' ? qualityLabel(job.params.quality) : '默认质量'} · {job.images.length} 张图片</span>
											<button type="button" onclick={() => void regenerateJob(job)} disabled={actionBusy === 'regenerate'}>
												<RefreshCw class={actionBusy === 'regenerate' ? 'status-spin' : undefined} aria-hidden="true" size={14} />重新生成
											</button>
										</div>
									{:else if ['queued', 'processing'].includes(job.status)}
										<div class="studio-generating-stage" role="status">
											<LoaderCircle class="status-spin" aria-hidden="true" size={24} />
											<span>{job.status === 'queued' ? '任务等待 Worker 领取' : '正在等待上游返回图片'}</span>
										</div>
									{:else if job.error?.message}
										<div class="studio-result-error" role="alert">
											<AlertTriangle aria-hidden="true" size={18} />
											<span>{job.error.message}</span>
										</div>
									{/if}
								</div>
							</article>
						{/each}
					{/if}
				</div>
			</div>

			<div class="studio-composer-wrap">
				{#if error || message || overQuota}
					<p class="studio-composer-notice" class:error={Boolean(error) || overQuota} role={error ? 'alert' : 'status'}>
						{error || (overQuota ? '存储空间不足，请删除历史图片后再提交。' : message)}
					</p>
				{/if}
				<div class="studio-composer">
					{#if references.length || mask}
						<div class="studio-reference-strip">
							{#each references as reference, index (reference.previewUrl)}
								<div class="studio-reference-file" class:generated={Boolean(reference.sourceImageId)}>
									<img src={reference.previewUrl} alt="" />
									<span>
										<strong>{reference.sourceImageId ? '已引用上一张图片' : reference.file.name}</strong>
										<small>{reference.sourceImageId ? '输入修改要求，保留未提及的画面内容' : reference.title}</small>
									</span>
									<button type="button" onclick={() => removeReference(index)} aria-label={`删除 ${reference.file.name}`} title="移除参考图"><X size={13} /></button>
								</div>
							{/each}
							{#if mask}
								<span class="studio-reference-file mask">
									<SlidersHorizontal aria-hidden="true" size={15} />
									<span>{mask.name}</span>
									<button type="button" onclick={() => (mask = null)} aria-label="删除蒙版" title="删除蒙版"><Trash2 size={13} /></button>
								</span>
							{/if}
						</div>
					{/if}
					<label class="sr-only" for="studio-prompt">提示词</label>
					<textarea bind:this={promptInput} id="studio-prompt" rows="3" bind:value={prompt} onpaste={pasteReferenceImages} placeholder={canEdit ? '描述需要修改的内容，例如：保留主体构图，将背景改为日落海岸……' : '描述你想生成的画面……'}></textarea>
					<div class="studio-composer-bar">
						<div class="studio-composer-tools">
							<button type="button" class="studio-icon-button" onclick={() => fileInput?.click()} disabled={!supportsEditing || maxReferenceImages === 0 || references.length >= maxReferenceImages} aria-label="添加参考图片" title="添加参考图片"><Upload size={17} /></button>
							<button type="button" class="studio-icon-button" onclick={() => maskInput?.click()} disabled={!supportsMask || references.length === 0} aria-label="添加 PNG 蒙版" title="添加 PNG 蒙版"><ImagePlus size={17} /></button>
							<span class="studio-model-pill">{selectedModel || 'NO MODEL'}</span>
						</div>
						<button type="submit" class="studio-primary-button" disabled={busy || !tokens.length || !models.length || overQuota || !prompt.trim()}>
							{#if busy}<LoaderCircle class="status-spin" aria-hidden="true" size={15} />{:else}<WandSparkles aria-hidden="true" size={15} />{/if}
							{busy ? '提交中' : canEdit ? '应用图片编辑' : '生成图片'}
						</button>
					</div>
				</div>
				<input class="sr-only" bind:this={fileInput} type="file" accept="image/png,image/jpeg,image/webp" multiple onchange={(event) => addFiles(event, 'reference')} />
				<input class="sr-only" bind:this={maskInput} type="file" accept="image/png" onchange={(event) => addFiles(event, 'mask')} />
			</div>
		</section>

		<aside class="studio-inspector" class:mobile-active={mobilePanel === 'settings'}>
			<section class="studio-inspector-panel">
				<div class="studio-panel-heading"><h2>连接配置</h2><span class:online={Boolean(me && tokens.length)}>ONLINE</span></div>
				<div class="studio-field">
					<label for="token"><strong>OpenAPI 密钥</strong><span>NEW API</span></label>
					<select id="token" bind:value={selectedTokenId} onchange={onTokenChange}>
						<option value="">选择密钥</option>
						{#each tokens as token (token.id)}
							<option value={String(token.id)} selected={String(token.id) === selectedTokenId}>{token.name} · {token.masked_key}</option>
						{/each}
					</select>
				</div>
				<div class="studio-field">
					<label for="model"><strong>图片模型</strong><span>{models.length} AVAILABLE</span></label>
					<select id="model" bind:value={selectedModel} onchange={onModelChange}>
						<option value="">选择模型</option>
						{#each models as model (model.id)}
							<option value={model.id}>{model.display_name}</option>
						{/each}
					</select>
				</div>
			</section>

			<section class="studio-inspector-panel">
				<div class="studio-panel-heading"><h2>生成参数</h2><span>{canEdit ? 'EDIT' : 'CREATE'}</span></div>

				{#if workbenchSettings.workbench_show_quality && qualityOptions.length}
					<div class="studio-field">
						<div class="studio-field-label"><strong>生成质量</strong><span>{quality.toUpperCase()}</span></div>
						<div class="studio-segmented quality" role="group" aria-label="生成质量">
							{#each qualityOptions as option (option)}
								<button type="button" class:active={quality === option} aria-pressed={quality === option} onclick={() => (quality = option)}>
									<strong>{qualityLabel(option)}</strong><small>{option.toUpperCase()}</small>
								</button>
							{/each}
						</div>
					</div>
				{/if}

				{#if sizePolicy}
					{#if workbenchSettings.workbench_show_resolution}
						<div class="studio-field">
							<div class="studio-field-label"><strong>分辨率</strong><span>{aspectRatio === 'auto' ? 'AUTO' : customSizeActive ? 'CUSTOM' : resolutionTier.toUpperCase()}</span></div>
							<div class="studio-segmented resolution" role="group" aria-label="图片分辨率">
								{#each resolutionTiers as option (option)}
									<button
										type="button"
										class:active={!customSizeActive && aspectRatio !== 'auto' && resolutionTier === option}
										aria-pressed={!customSizeActive && aspectRatio !== 'auto' && resolutionTier === option}
										title={option === '4k' ? '超过 2560 × 1440 的尺寸属于实验范围' : undefined}
										onclick={() => chooseResolutionTier(option)}
									>
										<strong>{option.toUpperCase()}</strong><small>{option === '4k' ? '实验' : '原生'}</small>
									</button>
								{/each}
							</div>
						</div>
					{/if}

					<div class="studio-field">
						<div class="studio-field-label"><strong>画面比例</strong><span>{size && size !== 'auto' ? size : 'AUTO'}</span></div>
						<div class="studio-size-grid">
							{#each presetRatios as option (option)}
								<button type="button" class:active={!customSizeActive && aspectRatio === option} aria-pressed={!customSizeActive && aspectRatio === option} onclick={() => chooseAspectRatio(option)}>
									<strong>{option === 'auto' ? '不指定' : option}</strong>
									<small>{option === 'auto' ? 'AUTO' : (presetSize(option)?.replace('x', ' × ') ?? 'N/A')}</small>
								</button>
							{/each}
						</div>
						{#if workbenchSettings.workbench_show_custom_dimensions}
							<div class="studio-dimension-editor">
								<label for="image-width"><span>宽度</span><output>{customWidth}px</output></label>
								<div><input id="image-width" type="range" min={sizePolicy.min_width} max={sizePolicy.max_width} step={sizePolicy.step} bind:value={customWidth} /><input aria-label="图片宽度" type="number" min={sizePolicy.min_width} max={sizePolicy.max_width} step={sizePolicy.step} bind:value={customWidth} /></div>
								<label for="image-height"><span>高度</span><output>{customHeight}px</output></label>
								<div><input id="image-height" type="range" min={sizePolicy.min_height} max={sizePolicy.max_height} step={sizePolicy.step} bind:value={customHeight} /><input aria-label="图片高度" type="number" min={sizePolicy.min_height} max={sizePolicy.max_height} step={sizePolicy.step} bind:value={customHeight} /></div>
								<button type="button" onclick={confirmCustomSize}>应用尺寸</button>
								<p class:error={Boolean(sizeError)}>{sizeError || sizePolicyHint()}</p>
							</div>
						{/if}
					</div>
				{:else if workbenchSettings.workbench_show_resolution && sizes.length}
					<div class="studio-field">
						<div class="studio-field-label"><strong>尺寸</strong><span>{size || 'AUTO'}</span></div>
						<div class="studio-size-grid">
							{#each sizes as option (option)}
								<button type="button" class:active={size === option} aria-pressed={size === option} onclick={() => chooseSize(option, false)}>
									<strong>{sizeRatioLabel(option)}</strong>
									<small>{option === 'auto' ? 'AUTO' : option.replace('x', ' × ')}</small>
								</button>
							{/each}
						</div>
					</div>
				{/if}

				<div class="studio-field">
					<label for="count"><strong>数量</strong><span>MAX {maxOutputs}</span></label>
					<input id="count" type="number" min={minOutputs} max={maxOutputs} bind:value={n} />
				</div>

				{#if formatOptions.length}
					<div class="studio-field">
						<div class="studio-field-label"><strong>图片格式</strong><span>{formatLabel(outputFormat)}</span></div>
							<div class="studio-segmented formats" role="group" aria-label="图片格式">
								{#each formatOptions as option (option)}
									<button type="button" class:active={outputFormat === option} aria-pressed={outputFormat === option} onclick={() => (outputFormat = option)}>{formatLabel(option)}</button>
							{/each}
						</div>
					</div>
				{/if}

				{#if supportsCompression && compressionCapability}
					<div class="studio-field studio-range-field">
						<label for="compression"><strong>图片压缩</strong><span>{outputCompression}%</span></label>
						<input id="compression" type="range" min={compressionCapability.min} max={compressionCapability.max} step={compressionCapability.step} bind:value={outputCompression} />
					</div>
				{/if}

				{#if canEdit && inputFidelityOptions.length}
					<div class="studio-field">
						<label for="fidelity"><strong>引用图片保真度</strong><span>EDIT</span></label>
						<select id="fidelity" bind:value={inputFidelity}>{#each inputFidelityOptions as option (option)}<option value={option}>{option === 'high' ? '高' : '低'}</option>{/each}</select>
					</div>
				{/if}
			</section>

			<section class="studio-inspector-panel studio-quota-panel">
				<div class="studio-panel-heading"><h2>存储空间</h2><span>{storage?.unlimited ? 'UNLIMITED' : `${Math.round(quotaPercent)}%`}</span></div>
				<div class="studio-quota-meter"><span style={`width:${quotaPercent}%`}></span></div>
				<div class="studio-quota-grid">
					<span><small>已使用</small><strong>{formatBytes(storage?.used_bytes ?? 0)}</strong></span>
					<span><small>临时文件</small><strong>{formatBytes(storage?.temporary_bytes ?? 0)}</strong></span>
					<span><small>任务预留</small><strong>{formatBytes(storage?.reserved_bytes ?? 0)}</strong></span>
					<span><small>剩余空间</small><strong>{quotaRemaining === null ? '无限制' : formatBytes(quotaRemaining)}</strong></span>
				</div>
			</section>

			<ServiceStatus />
		</aside>
	</fieldset>
</form>
