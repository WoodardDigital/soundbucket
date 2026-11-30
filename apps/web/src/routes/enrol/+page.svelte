<script lang="ts">
import { goto } from "$app/navigation";
import EnrolFlow from "$lib/auth/EnrolFlow.svelte";
import { afterEnrolPath } from "$lib/auth/guards";
import { nav, nextFromLocation } from "$lib/auth/next";
import { session } from "$lib/auth/session.svelte";

async function finish() {
  await session.refresh();
  // Forced enrolment on the way to a connection request: carry on to it.
  const next = nextFromLocation();
  if (next) {
    nav.hard(next);
    return;
  }
  // First run: the admin's library step was postponed until enrolment (see /setup/library).
  await goto(afterEnrolPath(session.me));
}
</script>

<svelte:head><title>Two-factor setup</title></svelte:head>

<main class="screen">
  <EnrolFlow onfinish={finish} restricted={session.status === "restricted"} />
</main>

<style>
  .screen {
    min-height: 100dvh;
    max-width: 440px;
    margin: 0 auto;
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
</style>
