<script lang="ts">
import { page } from "$app/state";
import { session } from "$lib/auth/session.svelte";

// Admin, upload, Drive and setup pages are not saved for offline use (the service worker fetches
// them when opened), so offline they end up here: say so plainly instead of "Internal Error".
const offline = $derived(
  session.offline || (typeof navigator !== "undefined" && navigator.onLine === false),
);
const notFound = $derived(page.status === 404);
</script>

<svelte:head><title>SoundBucket</title></svelte:head>

<div class="wrap" data-testid="error-page">
  {#if notFound}
    <h1 class="page-title">Page not found</h1>
    <p>There is nothing at this address.</p>
  {:else if offline}
    <h1 class="page-title">You're offline</h1>
    <p>This page isn't saved for offline use. Open it again when you're connected.</p>
  {:else}
    <h1 class="page-title">Something went wrong</h1>
    <p>This page couldn't be loaded.</p>
    <button type="button" class="btn-secondary" onclick={() => location.reload()}>Reload</button>
  {/if}
  <p><a class="link-accent" href="/">Go to Home</a></p>
</div>

<style>
  .wrap {
    padding: 24px 16px;
  }
  p {
    color: var(--muted);
    margin: 8px 0 16px;
  }
</style>
