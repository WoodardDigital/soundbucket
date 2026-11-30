<script lang="ts">
let { label, pressed, onclick }: { label: string; pressed: boolean; onclick: () => void } =
  $props();
</script>

<button class="chip" class:on={pressed} aria-pressed={pressed} {onclick}>{label}</button>

<style>
  .chip {
    height: 44px;
    padding: 0 16px;
    border-radius: 22px;
    background: var(--chip);
    color: var(--text-2);
    font-size: 14px;
    font-weight: 600;
    white-space: nowrap;
    flex: none;
  }
  .chip.on {
    background: var(--accent);
    color: var(--on-accent);
  }
</style>
