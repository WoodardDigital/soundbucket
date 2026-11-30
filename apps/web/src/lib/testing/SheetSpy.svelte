<script lang="ts">
// Test stand-in for AddToPlaylistSheet: shows what it would add while open.
let {
  open = $bindable(false),
  target,
}: { open?: boolean; target: { kind: string; trackIds?: string[]; label?: string } | null } =
  $props();
</script>

{#if open && target}
  <div data-testid="sheet">{target.kind}|{target.trackIds?.join(",")}|{target.label}</div>
{/if}
