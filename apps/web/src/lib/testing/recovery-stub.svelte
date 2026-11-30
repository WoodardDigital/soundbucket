<script lang="ts">
let { codes, onfinish }: { codes: string[]; onfinish: () => void } = $props();
</script>
<ul>{#each codes as c}<li>{c}</li>{/each}</ul>
<button onclick={onfinish}>Done</button>
