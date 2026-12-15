<script lang="ts">
import { page } from "$app/state";
import { session } from "$lib/auth/session.svelte";
import Icon from "./Icon.svelte";
import { isActivePath, mainTabs } from "./nav";

const tabs = $derived(mainTabs(session.isAdmin, session.hasSermons));
</script>

<!-- Modern theme, desktop: the main tabs (Admin for server admins) as a left sidebar. -->
<nav aria-label="Main" data-variant="sidebar">
  {#each tabs as t (t.href)}
    {@const on = isActivePath(page.url.pathname, t.href)}
    <a href={t.href} class:active={on} aria-current={on ? "page" : undefined}>
      <Icon name={t.icon} />
      {t.label}
    </a>
  {/each}
</nav>

<style>
  nav {
    width: var(--side-w);
    flex: none;
    background: var(--surface);
    padding: 16px 12px;
    display: flex;
    flex-direction: column;
    gap: 4px;
    overflow-y: auto;
  }
  a {
    min-height: 48px;
    display: flex;
    align-items: center;
    gap: 16px;
    padding: 0 16px;
    border-radius: 8px;
    font-size: 15px;
    font-weight: 600;
    color: var(--muted);
  }
  a:hover {
    color: var(--text);
    background: var(--chip);
  }
  a.active {
    color: var(--accent-text);
    background: var(--chip);
  }
</style>
