<script lang="ts">
	import { resolve } from '$app/paths';
	import { onMount } from 'svelte';
	import logo from '../../assets/logo.png';
	import { Image as ImageIcon, LogIn, LogOut, ShieldCheck, UserRound } from '@lucide/svelte';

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

<header class="site-header">
	<div class="shell-container header-inner">
		<a class="brand" href={resolve('/')} aria-label="文生图工作台首页">
			<img src={logo} alt="" class="brand-logo" />
			<span>文生图</span>
		</a>

		<nav aria-label="主导航" class="primary-nav">
			<a href={resolve('/')} aria-current="page" class="nav-link">
				<ImageIcon aria-hidden="true" size={16} strokeWidth={1.8} />
				<span>工作台</span>
			</a>
		</nav>

		{#if user}
			<div class="header-account-actions">
				<span class="account-chip" aria-label={`当前账户：${user.username}`}>
					<UserRound aria-hidden="true" size={17} strokeWidth={1.8} />
					<span>{user.username}</span>
				</span>
				{#if user.role >= 10}
					<a class="header-icon-link" href={resolve('/admin')} aria-label="管理控制台" title="管理控制台">
						<ShieldCheck aria-hidden="true" size={16} strokeWidth={1.8} />
					</a>
				{/if}
				<button class="header-icon-link" type="button" onclick={() => void logout()} aria-label="退出登录" title="退出登录">
					<LogOut aria-hidden="true" size={16} strokeWidth={1.8} />
				</button>
			</div>
		{:else if checked}
			<span class="account-chip" title="请从 New API 登录">
				<LogIn aria-hidden="true" size={16} strokeWidth={1.8} />
				<span>请从 New API 登录</span>
			</span>
		{:else}
			<span class="account-chip" aria-label="账户状态：检查中"><UserRound aria-hidden="true" size={17} strokeWidth={1.8} /><span>检查中</span></span>
		{/if}
	</div>
</header>
