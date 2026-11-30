<script lang="ts">
import { toast } from "./toast.svelte";
</script>

<div class="toasts" role="status" aria-live="polite">
  {#each toast.items as t (t.id)}
    <div class="toast">
      <span>{t.text}</span>
      {#if t.action}
        <button
          class="act"
          onclick={() => {
            t.action?.run();
            toast.dismiss(t.id);
          }}>{t.action.label}</button
        >
      {/if}
    </div>
  {/each}
</div>

<style>
  .toasts {
    position: fixed;
    left: 0;
    right: 0;
    bottom: calc(var(--tab-h) + 80px + env(safe-area-inset-bottom));
    z-index: 60;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
    pointer-events: none;
    padding: 0 16px;
  }
  .toast {
    pointer-events: auto;
    display: flex;
    align-items: center;
    gap: 12px;
    max-width: 480px;
    background: var(--toast-bg);
    color: var(--toast-text);
    border-radius: 10px;
    padding: 12px 16px;
    font-size: 14px;
    font-weight: 600;
    box-shadow: 0 6px 24px rgba(0, 0, 0, 0.45);
  }
  .act {
    min-height: 44px;
    padding: 0 6px;
    font-weight: 700;
    color: var(--toast-accent);
  }
</style>
