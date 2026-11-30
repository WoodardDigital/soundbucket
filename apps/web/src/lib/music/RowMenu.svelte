<script lang="ts">
import Icon from "../ui/Icon.svelte";
import Sheet from "../ui/Sheet.svelte";

export interface MenuItem {
  label: string;
  icon?: string;
  danger?: boolean;
  disabled?: boolean;
  /** Shown under the label (why the entry is disabled). */
  hint?: string;
  onselect: () => void;
}

let {
  open = $bindable(false),
  title = "More",
  items,
}: { open?: boolean; title?: string; items: MenuItem[] } = $props();

function pick(it: MenuItem) {
  if (it.disabled) return;
  open = false;
  it.onselect();
}
</script>

<Sheet {open} {title} onclose={() => (open = false)}>
  <ul>
    {#each items as it (it.label)}
      <li>
        <button class:danger={it.danger} disabled={it.disabled} onclick={() => pick(it)}>
          {#if it.icon}<Icon name={it.icon} size={20} />{/if}
          <span class="lbl">
            {it.label}
            {#if it.hint}<small>{it.hint}</small>{/if}
          </span>
        </button>
      </li>
    {/each}
  </ul>
</Sheet>

<style>
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  button {
    width: 100%;
    min-height: 52px;
    display: flex;
    align-items: center;
    gap: 14px;
    font-size: 15px;
    font-weight: 500;
    text-align: left;
    color: var(--text);
  }
  button.danger {
    color: var(--danger-text);
  }
  .lbl {
    display: flex;
    flex-direction: column;
  }
  small {
    font-size: 12px;
    font-weight: 400;
    color: var(--muted);
  }
  button:disabled {
    opacity: 0.5;
  }
</style>
