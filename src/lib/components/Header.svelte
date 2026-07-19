<script lang="ts">
	import { resolve } from '$app/paths';
	import { onMount } from 'svelte';
	import logo from '../../assets/logo.png';
	import { Home, Image as ImageIcon, LogIn, LogOut, ShieldCheck, UserRound } from '@lucide/svelte';

	interface Props {
		adminView?: boolean;
		studio?: boolean;
	}

	let { adminView = false, studio = false }: Props = $props();

	type MeResponse = {
		user: { username: string; role: number };
	};

	let user: MeResponse['user'] | null = $state(null);
	let checked = $state(false);

	onMount(() => {
		let active = true;
		void fetch('/api/v1/me', { cache: 'no-store', headers: { Accept: 'application/json' } })
			.then(async (response) => {
				if (!response.ok) return;
				const payload = (await response.json()) as MeResponse;
				if (active && payload.user) user = payload.user;
			})
			.catch(() => undefined)
			.finally(() => {
				if (active) checked = true;
			});
		return () => {
				active = false;
		};
	});

	function logout(): void {
		window.location.assign(resolve('/auth/logout'));
	}
</script>

<header class="site-header" class:studio-site-header={studio}>
	<div class="shell-container header-inner">
		<a class="brand" class:studio-brand={studio} href={resolve('/')} aria-label="文生图工作台首页">
			{#if studio}
				<span class="studio-brand-mark" aria-hidden="true">画</span>
				<span>画境 Image Studio</span>
			{:else}
				<img src={logo} alt="" class="brand-logo" />
				<span>文生图</span>
			{/if}
		</a>

		{#if studio}
			<div class="studio-session-title">
				<strong>{adminView ? '服务配置' : '新建图片'}</strong>
				<span>{adminView ? 'ADMIN CONSOLE / PLATFORM SETTINGS' : 'GPT IMAGE / ASYNC WORKSPACE'}</span>
			</div>
		{:else}
			<nav aria-label="主导航" class="primary-nav">
				<a href={resolve('/')} aria-current="page" class="nav-link">
					<ImageIcon aria-hidden="true" size={16} strokeWidth={1.8} />
					<span>工作台</span>
				</a>
			</nav>
		{/if}

		{#if user}
			<div class="header-account-actions">
				<span class="account-chip" aria-label={`当前账户：${user.username}`}>
					<UserRound aria-hidden="true" size={17} strokeWidth={1.8} />
					<span>{user.username}</span>
				</span>
				{#if adminView}
					<a class="header-icon-link" href={resolve('/')} aria-label="返回创作工作台" title="返回工作台">
						<Home aria-hidden="true" size={16} strokeWidth={1.8} />
					</a>
				{:else if user.role >= 10}
					<a class="header-icon-link" href={resolve('/admin')} aria-label="管理控制台" title="管理控制台">
						<ShieldCheck aria-hidden="true" size={16} strokeWidth={1.8} />
					</a>
				{/if}
				<button class="header-icon-link" type="button" onclick={() => void logout()} aria-label="退出登录" title="退出登录">
					<LogOut aria-hidden="true" size={16} strokeWidth={1.8} />
				</button>
			</div>
		{:else if checked}
			<a
				class="account-chip account-link account-login-link"
				href={resolve('/auth/login')}
				title="从 New API 登录或刷新会话"
				aria-label="从 New API 登录或刷新会话"
			>
				<LogIn aria-hidden="true" size={16} strokeWidth={1.8} />
				<span>从 New API 登录</span>
			</a>
		{:else}
			<span class="account-chip" aria-label="账户状态：检查中"><UserRound aria-hidden="true" size={17} strokeWidth={1.8} /><span>检查中</span></span>
		{/if}
	</div>
</header>
