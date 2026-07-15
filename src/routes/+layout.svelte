<script lang="ts">
	import { onMount } from 'svelte';
	import '../app.css';
	import Footer from '$lib/components/Footer.svelte';
	import Header from '$lib/components/Header.svelte';
	import { cleanupLegacyStorage } from '$lib/utils/legacyCleanup';

	interface Props {
		children?: import('svelte').Snippet;
	}

	let { children }: Props = $props();

	onMount(() => {
		cleanupLegacyStorage();
	});
</script>

<a class="skip-link" href="#main-content">跳到主内容</a>

<div class="app-shell">
	<Header />
	<main id="main-content" class="shell-container main-content" tabindex="-1">
		{@render children?.()}
	</main>
	<Footer />
</div>
