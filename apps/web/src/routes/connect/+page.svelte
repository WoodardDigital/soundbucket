<script lang="ts">
import Icon from "$lib/ui/Icon.svelte";
import { toast } from "$lib/ui/toast.svelte";

const url = $derived(`${typeof window === "undefined" ? "" : window.location.origin}/mcp`);
const command = $derived(`claude mcp add --transport http soundbucket ${url}`);
let copied = $state("");

async function copy(key: string, text: string) {
  try {
    await navigator.clipboard.writeText(text);
    copied = key;
    setTimeout(() => {
      if (copied === key) copied = "";
    }, 2000);
  } catch {
    // Clipboard blocked: the text stays selectable.
    toast.show("Couldn't copy. Select the text and copy it by hand.");
  }
}
</script>

<svelte:head><title>Connect Claude · SoundBucket</title></svelte:head>

<div class="page">
  <div class="top">
    <a href="/library/account" class="back" aria-label="Back to Account"><Icon name="back" /></a>
    <h1>Connect Claude</h1>
  </div>

  <p class="lead">
    Let Claude work with your SoundBucket: build playlists, find music, check what you've been
    listening to. You choose what it can do, and you can disconnect it any time in Account &amp;
    security.
  </p>

  <h2 class="section-title sec">Your server's address</h2>
  <div class="box">
    <input class="input mono" readonly value={url} aria-label="Connection address" onfocus={(e) => e.currentTarget.select()} />
    <button class="copy" onclick={() => copy("url", url)}>{copied === "url" ? "Copied" : "Copy"}</button>
  </div>

  <h2 class="section-title sec">Claude.ai (in the browser)</h2>
  <ol class="steps">
    <li>Open Settings, then Connectors.</li>
    <li>Choose Add custom connector and paste the address above.</li>
    <li>Sign in to SoundBucket if asked, then choose what to allow.</li>
  </ol>

  <h2 class="section-title sec">Claude apps (desktop and mobile)</h2>
  <p class="p">
    Add the connector on Claude.ai as above. It shows up in the Claude desktop and mobile apps once
    you're signed in to the same account.
  </p>

  <h2 class="section-title sec">Claude Code</h2>
  <p class="p">Run this in a terminal, then follow the sign-in link it opens:</p>
  <div class="box">
    <input class="input mono" readonly value={command} aria-label="Claude Code command" onfocus={(e) => e.currentTarget.select()} />
    <button class="copy" onclick={() => copy("cmd", command)}>{copied === "cmd" ? "Copied" : "Copy"}</button>
  </div>

  <h2 class="section-title sec">What it can and can't do</h2>
  <p class="p">
    It can search your library, build and tidy playlists, like songs, follow podcasts and request
    albums. The only things it can delete are songs in your playlists and your own playlists, and
    your AI app should ask you first. It can't play audio. Admins can also let it do everyday
    admin jobs, after a two-factor check.
  </p>
</div>

<style>
  @media (min-width: 700px) {
    .page { max-width: var(--col); margin: 0 auto; }
  }
  .top { display: flex; align-items: center; gap: 4px; padding: 8px 8px 0; }
  .top h1 { font-family: var(--font-display); font-size: 22px; font-weight: 700; letter-spacing: -0.01em; }
  .back { width: 48px; height: 48px; display: flex; align-items: center; justify-content: center; }
  .lead, .p { margin: 12px 16px 0; font-size: 14px; line-height: 1.5; color: var(--text-2); }
  .sec { margin: 28px 16px 0; }
  .box { margin: 12px 16px 0; display: flex; gap: 8px; }
  .box .input { flex: 1; min-width: 0; height: 48px; font-size: 13px; }
  .copy { height: 48px; min-width: 80px; padding: 0 16px; border-radius: 24px; background: var(--accent); color: var(--on-accent); font-size: 14px; font-weight: 700; }
  .steps { margin: 12px 16px 0; padding-left: 20px; font-size: 14px; line-height: 1.6; color: var(--text-2); display: flex; flex-direction: column; gap: 4px; }
</style>
