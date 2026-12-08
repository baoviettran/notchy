<script lang="ts">
	import Switch from '$lib/components/primitives/Switch.svelte';
	import * as m from '$lib/paraglide/messages';

	let {
		checked = $bindable(false)
	}: {
		checked?: boolean;
	} = $props();
</script>

<Switch bind:checked label={m.reports_include_adjustments()} />
