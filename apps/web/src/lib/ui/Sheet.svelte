<script lang="ts">
import type { Snippet } from "svelte";
import Icon from "./Icon.svelte";

/** Bottom sheet dialog. Esc and a tap on the backdrop close it; focus moves in and is restored. */
let {
  open,
  title,
  onclose,
  children,
}: { open: boolean; title: string; onclose: () => void; children: Snippet } = $props();

let panel = $state<HTMLDivElement | null>(null);
let previous: Element | null = null;
const titleId = `sheet-${Math.random().toString(36).slice(2, 8)}`;

$effect(() => {
  if (open && panel) {
    previous = document.activeElement;
    const first = panel.querySelector<HTMLElement>(
      "input, button:not(.close), select, textarea, [href], [tabindex]:not([tabindex='-1'])",
    );
    (first ?? panel).focus({ preventScroll: true });
    return () => {
      // Without preventScroll the browser scrolls the page to the trigger button, moving what
      // the user was looking at (the trigger is often a row that has since gone).
      if (previous instanceof HTMLElement) previous.focus({ preventScroll: true });
    };
  }
});

function onkeydown(e: KeyboardEvent) {
  if (e.key === "Escape") {
    e.stopPropagation();
    onclose();
    return;
  }
  if (e.key !== "Tab" || !panel) return;
  const items = [
    ...panel.querySelectorAll<HTMLElement>(
      "button, input, select, textarea, a[href], [role='slider'], [tabindex]:not([tabindex='-1'])",
    ),
  ].filter((el) => !el.hasAttribute("disabled"));
  if (items.length === 0) return;
  const first = items[0] as HTMLElement;
  const last = items[items.length - 1] as HTMLElement;
  if (e.shiftKey && document.activeElement === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first.focus();
  }
}
</script>

{#if open}
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
  <div class="backdrop" onclick={onclose}></div>
  <div
    class="sheet"
    role="dialog"
    aria-modal="true"
    aria-labelledby={titleId}
    tabindex="-1"
    bind:this={panel}
    {onkeydown}
  >
    <div class="grab" aria-hidden="true"></div>
    <div class="head">
      <h2 id={titleId}>{title}</h2>
      <button class="close" aria-label="Close" onclick={onclose}><Icon name="close" /></button>
    </div>
    <div class="body">
      {@render children()}
    </div>
  </div>
{/if}

<style>
  .backdrop {
    position: fixed;
    inset: 0;
    background: var(--overlay-scrim);
    z-index: 70;
  }
  .sheet {
    position: fixed;
    left: 0;
    right: 0;
    bottom: 0;
    z-index: 71;
    max-width: var(--col);
    margin: 0 auto;
    max-height: 85dvh;
    display: flex;
    flex-direction: column;
    background: var(--surface);
    border: 1px solid var(--border);
    border-bottom: 0;
    border-radius: 16px 16px 0 0;
    padding-bottom: env(safe-area-inset-bottom);
    outline: none;
  }
  .grab {
    width: 36px;
    height: 4px;
    border-radius: 2px;
    background: var(--border);
    margin: 8px auto 0;
  }
  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 4px 8px 0 20px;
  }
  h2 {
    font-family: var(--font-display);
    font-size: 18px;
    font-weight: 700;
  }
  .close {
    width: 48px;
    height: 48px;
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--muted);
  }
  .body {
    overflow-y: auto;
    padding: 4px 20px 20px;
  }
  /* Tablet and desktop: a centred dialog (max 560 px) instead of a bottom sheet. */
  @media (min-width: 700px) {
    .sheet {
      inset: 0;
      margin: auto;
      width: min(560px, calc(100% - 32px));
      max-width: none;
      height: fit-content;
      max-height: min(85dvh, 760px);
      border: 1px solid var(--border);
      border-radius: var(--radius-card, 8px);
      padding-bottom: 0;
      box-shadow: 0 8px 32px rgba(0, 0, 0, 0.45);
    }
    .grab {
      display: none;
    }
    .head {
      padding-top: 12px;
    }
  }
</style>
