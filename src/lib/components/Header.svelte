<script lang="ts">
	import { resolve } from '$app/paths';
	import logo from '../../assets/logo.png';
	import { Image as ImageIcon, UserRound } from '@lucide/svelte';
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

		<div class="account-chip" aria-label="账户状态：未连接">
			<UserRound aria-hidden="true" size={17} strokeWidth={1.8} />
			<span>未连接</span>
		</div>
	</div>
</header>
