<script lang="ts">
import Drawer from "$lib/ui/Drawer.svelte";
import TopBar from "$lib/ui/TopBar.svelte";

/** The Classic top bar and drawer wired the way the root layout wires them. */
let { persistent = false }: { persistent?: boolean } = $props();
let open = $state(false);
</script>

<TopBar showMenu={!persistent} onmenu={() => (open = true)} />
<Drawer {open} {persistent} onclose={() => (open = false)} />
