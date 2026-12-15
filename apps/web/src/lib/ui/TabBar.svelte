<script lang="ts">
import { page } from "$app/state";
import { session } from "$lib/auth/session.svelte";
import Icon from "./Icon.svelte";
import { isActivePath, mainTabs } from "./nav";

const tabs = $derived(mainTabs(session.isAdmin, session.hasSermons));

function active(href: string): boolean {
  return isActivePath(page.url.pathname, href);
}
</script>

<nav aria-label="Main" data-variant="tabs" style:grid-template-columns="repeat({tabs.length}, minmax(0, 1fr))">
  {#each tabs as t (t.href)}
    <a href={t.href} class:active={active(t.href)} aria-current={active(t.href) ? "page" : undefined}>
      <Icon name={t.icon} />
      <span class="label">{t.label}</span>
    </a>
  {/each}
</nav>

<style>
  nav {
    height: var(--tab-h);
    display: grid;
    flex: none;
    background: linear-gradient(transparent, var(--bg) 30%);
    padding-bottom: env(safe-area-inset-bottom);
  }
  a {
    min-width: 0;
    min-height: 48px;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 4px;
    font-size: 11px;
    color: var(--muted);
  }
  /* Six columns at 320 px are about 53 px each: a long label is cut short rather than pushed out. */
  .label {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  a.active {
    color: var(--accent-text);
    font-weight: 600;
  }
</style>
