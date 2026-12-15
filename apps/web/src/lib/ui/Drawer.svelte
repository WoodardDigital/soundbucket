<script lang="ts">
import type { PlaylistSummary } from "@soundbucket/api";
import { untrack } from "svelte";
import { page } from "$app/state";
import { api } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import Icon from "./Icon.svelte";
import { ADMIN_TAB, isActivePath } from "./nav";

/**
 * Classic theme side menu (docs/THEMES-SPEC.md §4). `persistent` (desktop): always visible,
 * beside the content. Otherwise it is a slide-over: hidden until `open`, with a scrim; Escape, the
 * scrim and any navigation close it, focus moves in and returns to whatever opened it.
 */
let { open, persistent, onclose }: { open: boolean; persistent: boolean; onclose: () => void } =
  $props();

const MAIN = $derived([
  { href: "/", label: "Listen now", icon: "home" },
  { href: "/music", label: "Music library", icon: "music" },
  { href: "/books", label: "Audiobooks", icon: "books" },
  ...(session.hasSermons ? [{ href: "/sermons", label: "Sermons", icon: "mic" }] : []),
  { href: "/podcasts", label: "Podcasts", icon: "mic" },
]);
const MAX_PLAYLISTS = 8;

let panel = $state<HTMLElement | null>(null);
let playlists = $state<PlaylistSummary[]>([]);

const path = $derived(page.url.pathname);
const overlay = $derived(!persistent);
const visible = $derived(persistent || open);

function here(href: string): boolean {
  return isActivePath(path, href);
}

const footer = $derived([
  {
    href: "/library",
    label: "Library",
    icon: "library",
    on: here("/library") && !here("/library/upload") && !here("/library/account"),
  },
  ...(session.uploadRow === "on"
    ? [{ href: "/library/upload", label: "Upload", icon: "upload", on: here("/library/upload") }]
    : []),
  // Server admins only, in the lower group just before Settings (same tab list as the bottom bar).
  ...(session.isAdmin
    ? [
        {
          href: ADMIN_TAB.href,
          label: ADMIN_TAB.label,
          icon: ADMIN_TAB.icon,
          on: here(ADMIN_TAB.href),
        },
      ]
    : []),
  { href: "/library/account", label: "Settings", icon: "settings", on: here("/library/account") },
]);

// The user's playlists, refreshed when the menu is shown and after every navigation. Library and
// offline state are tracked (via `canList`): the session often finishes loading after the menu mounts.
const canList = $derived(!session.offline && session.musicLibraries.length > 0);
let fetchToken = 0;
$effect(() => {
  void path;
  const show = visible && canList;
  untrack(() => {
    if (!show) return;
    const mine = ++fetchToken;
    api
      .playlists()
      .then((r) => {
        if (mine === fetchToken) playlists = r.playlists.slice(0, MAX_PLAYLISTS);
      })
      .catch(() => {
        // the list simply stays as it was
      });
  });
});

// Slide-over: close after a navigation.
$effect(() => {
  void path;
  untrack(() => {
    if (overlay && open) onclose();
  });
});

// Slide-over: focus in on open, back to the opener on close.
$effect(() => {
  if (!(overlay && open && panel)) return;
  const previous = document.activeElement;
  const first = panel.querySelector<HTMLElement>("a[href][aria-current='page'], a[href]");
  (first ?? panel).focus();
  return () => {
    if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
  };
});

function onkeydown(e: KeyboardEvent) {
  if (!(overlay && open)) return;
  if (e.key === "Escape") {
    e.stopPropagation();
    onclose();
    return;
  }
  if (e.key !== "Tab" || !panel) return;
  const items = [...panel.querySelectorAll<HTMLElement>("a[href]")];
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

<svelte:window {onkeydown} />

{#if overlay && open}
  <button class="scrim" tabindex="-1" aria-label="Close menu" onclick={onclose}></button>
{/if}
<nav
  class="drawer"
  class:overlay
  class:open
  aria-label="Main menu"
  tabindex="-1"
  bind:this={panel}
  inert={overlay && !open}
>
  {#each MAIN as it (it.href)}
    {@const on = here(it.href)}
    <a class="item" class:active={on} href={it.href} aria-current={on ? "page" : undefined} onclick={onclose}>
      <Icon name={it.icon} size={22} />
      <span>{it.label}</span>
    </a>
  {/each}

  {#if playlists.length > 0}
    <div class="rule"></div>
    <h2 class="head">Playlists</h2>
    {#each playlists as p (p.id)}
      {@const href = `/music/playlists/${p.id}`}
      {@const on = here(href)}
      <a class="pl" class:active={on} {href} aria-current={on ? "page" : undefined} onclick={onclose}>
        {p.name}
      </a>
    {/each}
  {/if}

  <div class="rule"></div>
  {#each footer as it (it.href)}
    {@const on = it.on}
    <a class="item" class:active={on} href={it.href} aria-current={on ? "page" : undefined} onclick={onclose}>
      <Icon name={it.icon} size={22} /><span>{it.label}</span>
    </a>
  {/each}
</nav>

<style>
  .drawer {
    width: var(--drawer-w);
    flex: none;
    background: var(--nav-bg);
    box-shadow: 1px 0 0 var(--border);
    padding: 8px 0;
    overflow-y: auto;
    outline: none;
  }
  .drawer.overlay {
    position: fixed;
    top: 0;
    bottom: 0;
    left: 0;
    z-index: 60;
    max-width: 86vw;
    box-shadow: 2px 0 8px rgba(0, 0, 0, 0.35);
    transform: translateX(-100%);
    visibility: hidden;
    transition:
      transform 0.2s ease,
      visibility 0.2s;
  }
  .drawer.overlay.open {
    transform: none;
    visibility: visible;
  }
  .scrim {
    position: fixed;
    inset: 0;
    z-index: 59;
    background: var(--overlay-scrim);
    cursor: default;
  }
  .item,
  .pl {
    display: flex;
    align-items: center;
    gap: 24px;
    min-height: 48px;
    padding: 0 24px;
    font-size: 14px;
    color: var(--text-2);
  }
  .pl {
    display: block;
    line-height: 48px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .item:hover,
  .pl:hover {
    background: var(--chip);
  }
  .active {
    background: var(--nav-active-bg);
    color: var(--nav-active-text);
    font-weight: 500;
  }
  .rule {
    height: 1px;
    background: var(--border);
    margin: 8px 0;
  }
  .head {
    padding: 12px 24px 4px;
    font-size: 13px;
    font-weight: 500;
    color: var(--muted);
  }
</style>
