<script lang="ts">
import { goto } from "$app/navigation";
import { page } from "$app/state";
import { session } from "$lib/auth/session.svelte";
import { initialOf } from "$lib/format";
import { chrome } from "./chrome.svelte";
import Icon from "./Icon.svelte";

/**
 * Classic theme top app bar (docs/THEMES-SPEC.md §4): menu button, section title, search and
 * the account avatar, plus an optional second row of section tabs a page registers in `chrome`.
 * `showMenu` is false when the drawer is always visible (desktop).
 */
let { showMenu, onmenu }: { showMenu: boolean; onmenu: () => void } = $props();

const path = $derived(page.url.pathname);
const title = $derived.by(() => {
  const is = (p: string) => path === p || path.startsWith(`${p}/`);
  if (path === "/") return "Listen now";
  if (is("/music")) return "Music library";
  if (is("/books")) return "Audiobooks";
  if (is("/sermons")) return "Sermons";
  if (is("/podcasts")) return "Podcasts";
  if (is("/library")) return "Library";
  if (is("/admin")) return "Admin";
  if (is("/search")) return "Search";
  return "SoundBucket";
});

// On /search the page's own field is the real input, so the bar's search is left out there.
const onSearchPage = $derived(path === "/search");
let typed = $state("");

function submit(e: SubmitEvent) {
  e.preventDefault();
  const q = typed.trim();
  typed = "";
  void goto(q ? `/search?q=${encodeURIComponent(q)}` : "/search");
}
</script>

<header>
  <div class="row">
    {#if showMenu}
      <button class="icon menu" aria-label="Menu" onclick={onmenu}><Icon name="menu" /></button>
    {/if}
    <span class="title">{title}</span>
    {#if !onSearchPage}
      <form class="search wide" role="search" onsubmit={submit}>
        <Icon name="search" size={20} />
        <input
          type="search"
          name="q"
          aria-label="Search music, books and podcasts"
          placeholder="Search music, books and podcasts"
          autocomplete="off"
          value={typed}
          oninput={(e) => (typed = e.currentTarget.value)}
        />
      </form>
    {/if}
    <span class="grow"></span>
    {#if !onSearchPage}
      <a class="icon narrow" href="/search" aria-label="Search"><Icon name="search" size={22} /></a>
    {/if}
    <a class="avatar" href="/library/account" aria-label="Account">
      <span>{initialOf(session.displayName)}</span>
    </a>
  </div>
  {#if chrome.tabs.length > 0}
    <nav class="tabs" aria-label={chrome.tabsLabel}>
      {#each chrome.tabs as t (t.id)}
        <a href={t.href} class:on={t.active} aria-current={t.active ? "page" : undefined}>{t.label}</a>
      {/each}
    </nav>
  {/if}
</header>

<style>
  header {
    flex: none;
    background: var(--topbar-bg);
    color: var(--topbar-text);
    box-shadow: 0 2px 4px rgba(0, 0, 0, 0.25);
    position: relative;
    z-index: 5;
  }
  :global(:root[data-scheme="dark"]) header {
    border-bottom: 3px solid var(--accent);
  }
  .row {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 8px 4px;
  }
  .icon {
    width: 44px;
    height: 44px;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
    flex: none;
    color: inherit;
  }
  .icon:hover,
  .avatar:hover span {
    background: rgba(255, 255, 255, 0.14);
  }
  .title {
    flex: 1 1 auto;
    font-size: 20px;
    font-weight: 500;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .grow {
    display: none;
  }
  .avatar {
    width: 44px;
    height: 44px;
    display: flex;
    align-items: center;
    justify-content: center;
    flex: none;
  }
  .avatar span {
    width: 40px;
    height: 40px;
    border-radius: 50%;
    border: 2px solid rgba(255, 255, 255, 0.7);
    background: rgba(0, 0, 0, 0.3);
    color: var(--topbar-text);
    display: flex;
    align-items: center;
    justify-content: center;
    font-weight: 500;
  }
  .search.wide {
    display: none;
  }
  .tabs {
    display: flex;
    gap: 4px;
    padding: 0 8px;
    overflow-x: auto;
    scrollbar-width: none;
  }
  .tabs a {
    min-height: 48px;
    padding: 0 16px;
    display: flex;
    align-items: center;
    font-size: 14px;
    font-weight: 500;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    border-bottom: 3px solid transparent;
    white-space: nowrap;
  }
  .tabs a.on {
    border-bottom-color: var(--topbar-text);
    font-weight: 700;
  }
  .tabs a:hover {
    background: rgba(255, 255, 255, 0.1);
  }

  @media (min-width: 700px) {
    .row {
      gap: 16px;
      padding: 10px 16px;
    }
    .title {
      flex: 0 0 auto;
      width: 188px;
    }
    .grow {
      display: block;
      flex: 1 1 0;
    }
    .narrow {
      display: none;
    }
    .search.wide {
      flex: 1 1 320px;
      max-width: 680px;
      min-width: 0;
      display: flex;
      align-items: center;
      gap: 12px;
      height: 44px;
      padding: 0 12px;
      background: var(--surface);
      color: var(--muted);
      border-radius: 2px;
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.2);
    }
    .search input {
      flex: 1;
      min-width: 0;
      border: 0;
      background: transparent;
      color: var(--text);
      font-size: 16px;
      height: 100%;
    }
    .tabs {
      padding: 0 16px;
    }
  }
  @media (min-width: 1100px) {
    .tabs {
      padding-left: calc(var(--drawer-w) + 24px);
    }
  }
</style>
