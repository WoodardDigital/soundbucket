<script lang="ts">
import type { Selection } from "./selection.svelte";

/** The visible way into selection mode (touch users can also long-press a row). */
let { sel, label = "Select" }: { sel: Selection; label?: string } = $props();
</script>

{#if !sel.active}
  <button class="selbtn" onclick={() => sel.enter()}>{label}</button>
{/if}

<style>
  .selbtn {
    height: 48px;
    padding: 0 14px;
    border-radius: 8px;
    background: var(--chip);
    color: var(--text);
    font-size: 13px;
    font-weight: 600;
  }
</style>
