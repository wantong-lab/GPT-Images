<script lang="ts">
	import { page } from '$app/state';
	import { onMount } from 'svelte';
	import '../app.css';
	import Footer from '$lib/components/Footer.svelte';
	import Header from '$lib/components/Header.svelte';
	import { cleanupLegacyStorage } from '$lib/utils/legacyCleanup';

	interface Props {
		children?: import('svelte').Snippet;
	}

	let { children }: Props = $props();
	const isStudio = $derived(page.route.id === '/');
	const isAdmin = $derived(page.route.id === '/admin');
	const isImmersive = $derived(isStudio || isAdmin);

	onMount(() => {
		cleanupLegacyStorage();
	});
</script>

<a class="skip-link" href="#main-content">跳到主内容</a>

<div class="app-shell" class:immersive-shell={isImmersive}>
	<Header studio={isImmersive} adminView={isAdmin} />
	<main
		id="main-content"
		class:shell-container={!isImmersive}
		class:main-content={!isImmersive}
		class:immersive-main={isImmersive}
		tabindex="-1"
	>
		{@render children?.()}
	</main>
	{#if !isImmersive}<Footer />{/if}
</div>
