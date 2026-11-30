<script lang="ts">
import { onMount } from "svelte";
import { goto } from "$app/navigation";

/** The admin tools moved to their own Admin tab. Old links and bookmarks land here and move on. */
onMount(() => {
  void goto("/admin", { replaceState: true });
});
</script>

<svelte:head><title>Admin · SoundBucket</title></svelte:head>
