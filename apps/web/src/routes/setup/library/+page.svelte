<script lang="ts">
import { onMount } from "svelte";
import { goto } from "$app/navigation";
import { needsFirstLibrary } from "$lib/auth/guards";
import LibraryStep from "$lib/auth/LibraryStep.svelte";
import { session } from "$lib/auth/session.svelte";

// Reached after the forced two-factor enrolment. Skipped when a library exists or for non-admins.
let ready = $state(false);
onMount(async () => {
  if (!session.me) await session.refresh();
  if (!needsFirstLibrary(session.me)) {
    await goto("/", { replaceState: true });
    return;
  }
  ready = true;
});
</script>

<svelte:head><title>Create your first library</title></svelte:head>

{#snippet head()}
  <p class="eyebrow">First-run setup</p>
  <h1 class="page-title title">Create your first library</h1>
{/snippet}

<main class="screen">
  {#if ready}
    <LibraryStep header={head} oncreated={() => goto("/")} />
  {/if}
</main>

<style>
  .screen {
    min-height: 100dvh;
    max-width: 440px;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
  }
  @media (min-width: 700px) {
    .screen {
      min-height: 0;
      margin: 48px auto;
      background: var(--surface);
      border-radius: var(--radius-card);
      box-shadow: var(--card-shadow);
    }
  }
  .eyebrow {
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--muted);
  }
  .title {
    margin-top: 6px;
    letter-spacing: -0.01em;
  }
</style>
