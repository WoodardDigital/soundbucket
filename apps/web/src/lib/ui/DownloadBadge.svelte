<script lang="ts">
import Icon from "./Icon.svelte";
</script>

<span class="badge" role="img" aria-label="Downloaded"><Icon name="check-circle" size={14} /></span>

<style>
  .badge {
    display: inline-flex;
    color: var(--accent-text);
    flex: none;
  }
</style>
