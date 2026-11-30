<script lang="ts">
import Icon from "../ui/Icon.svelte";

/** The tick circle at the start of a row in selection mode. Decorative: the row carries aria-pressed. */
let { on }: { on: boolean } = $props();
</script>

<span class="mark" class:on aria-hidden="true">
  {#if on}<Icon name="check" size={16} />{/if}
</span>

<style>
  .mark {
    width: 24px;
    height: 24px;
    flex: none;
    border-radius: 50%;
    border: 2px solid var(--dim);
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--on-accent);
  }
  .mark.on {
    background: var(--accent);
    border-color: var(--accent);
  }
</style>
