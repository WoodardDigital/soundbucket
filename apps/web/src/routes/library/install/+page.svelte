<script lang="ts">
import { session } from "$lib/auth/session.svelte";
import { installPrompt } from "$lib/install.svelte";
import { desktopBrowser, detectPlatform, isStandalone, type Platform } from "$lib/install-platform";
import Icon from "$lib/ui/Icon.svelte";
import { toast } from "$lib/ui/toast.svelte";

// The app never renders on the server, so the browser's own values are read here.
const platform = detectPlatform({
  userAgent: navigator.userAgent,
  platform: navigator.platform,
  maxTouchPoints: navigator.maxTouchPoints,
  uaDataPlatform: (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData
    ?.platform,
});
const browser = desktopBrowser(navigator.userAgent);
const standalone = isStandalone();
const signedIn = $derived(session.status === "signed-in" || session.status === "offline");

const HEAD: Record<Platform, string> = {
  ios: "On iPhone or iPad",
  android: "On Android",
  desktop: "On a computer",
};
const OTHER: Record<Platform, string> = {
  ios: "iPhone and iPad",
  android: "Android",
  desktop: "Computer",
};
const others = (["ios", "android", "desktop"] as const).filter((p) => p !== platform);

// The native Android app ships as a signed APK on GitHub Releases, never on Google Play. Obtainium installs it
// from there and keeps it updated.
const ANDROID_REPO = "https://github.com/WoodardDigital/soundbucket";
const ANDROID_RELEASES = `${ANDROID_REPO}/releases/latest`;
const OBTAINIUM = "https://obtainium.imranr.dev/";
const OBTAINIUM_ADD = `obtainium://add/${ANDROID_REPO}`;
const serverAddress = location.origin;

let installing = $state(false);
async function install() {
  if (installing) return;
  installing = true;
  try {
    const outcome = await installPrompt.install();
    if (outcome === "accepted") toast.show("SoundBucket is installed.");
  } catch {
    toast.show("Couldn't open the install prompt. Use the browser menu instead.");
  } finally {
    installing = false;
  }
}
</script>

<svelte:head><title>Install the app · SoundBucket</title></svelte:head>

{#snippet installButton()}
  <button class="btn-primary install" data-testid="install-button" onclick={install} disabled={installing}>
    Install SoundBucket
  </button>
{/snippet}

<!-- primary: this device's own section. The prompt only ever belongs to this device, so the
     button shows there and nowhere else. -->
{#snippet steps(p: Platform, primary: boolean)}
  {#if p === "ios"}
    <ol class="steps">
      <li>Open SoundBucket in <b>Safari</b>. On iOS 16.4 or later, Chrome and Edge work too: use their Share menu.</li>
      <li>
        Tap the <b>Share</b> button
        <svg viewBox="0 0 24 24" width="18" height="18" class="inline" aria-hidden="true"><path d="M12 3v12M8 7l4-4 4 4M5 11v9h14v-9" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" /></svg>
        (square with an arrow).
      </li>
      <li>Scroll down and tap <b>Add to Home Screen</b>.</li>
      <li>Keep <b>Open as Web App</b> on if it shows.</li>
      <li>Tap <b>Add</b>.</li>
    </ol>
    <p class="note">
      On iPhone, offline downloads and background audio work best from the home-screen app. iOS can clear
      an app's offline files if it isn't opened for a few weeks, so open it now and then.
    </p>
  {:else if p === "android"}
    <div class="native" data-testid="android-app">
      <h3 class="sub">The SoundBucket app</h3>
      <p class="note">
        The Android app plays in the background with the screen off, downloads for offline, and works with
        Android Auto and a home-screen widget. It isn't on Google Play: install it with <b>Obtainium</b>, which
        also keeps it up to date.
      </p>
      <ol class="steps">
        <li>
          Install <a class="link-accent" href={OBTAINIUM} target="_blank" rel="noopener noreferrer">Obtainium</a>.
        </li>
        <li>
          {#if primary}
            Tap <a class="link-accent" href={OBTAINIUM_ADD} data-testid="obtainium-add">Add to Obtainium</a>,
            or in Obtainium tap <b>Add app</b> and paste
          {:else}
            In Obtainium, tap <b>Add app</b> and paste
          {/if}
          <code>{ANDROID_REPO}</code>
        </li>
        <li>Tap <b>Install</b>. Allow Obtainium to install apps if Android asks.</li>
        <li>Open SoundBucket and sign in with the server address <code>{serverAddress}</code>.</li>
      </ol>
      <p class="note">
        Without Obtainium, download the APK from the
        <a class="link-accent" href={ANDROID_RELEASES} target="_blank" rel="noopener noreferrer">latest release</a>.
        You'll have to check for updates yourself.
      </p>
    </div>
    <h3 class="sub">Or install the web app</h3>
    {#if primary && installPrompt.deferred}
      {@render installButton()}
    {:else}
      <ol class="steps">
        <li>Open SoundBucket in <b>Chrome</b>, <b>Edge</b> or <b>Samsung Internet</b>.</li>
        <li>Tap the <b>⋮</b> menu at the top right.</li>
        <li>Tap <b>Install app</b> or <b>Add to Home screen</b>.</li>
        <li>Confirm.</li>
      </ol>
    {/if}
  {:else if primary && installPrompt.deferred}
    {@render installButton()}
  {:else if browser === "safari" && primary}
    <p class="note">On a Mac, Safari 17 or later: choose <b>File → Add to Dock</b>.</p>
  {:else if browser === "firefox" && primary}
    <p class="note">
      Firefox on a computer can't install web apps. Use SoundBucket in a tab, or open it in Chrome or Edge to
      install it.
    </p>
  {:else}
    <ol class="steps">
      <li>Click the install icon at the right of the address bar.</li>
      <li>Or open the browser menu and choose <b>Install SoundBucket</b>.</li>
    </ol>
  {/if}
{/snippet}

<div class="page">
  <div class="top">
    <a
      href={signedIn ? "/library" : "/login"}
      class="back"
      aria-label={signedIn ? "Back to Library" : "Back to sign in"}><Icon name="back" /></a>
    <h1>Install the app</h1>
  </div>

  {#if standalone}
    <section class="card done" data-testid="installed-card">
      <span class="ico ok"><Icon name="check-circle" /></span>
      <div class="txt">
        <h2 class="t">You're using the installed app</h2>
        <p class="s">SoundBucket is on this device as an app. There's nothing else to install.</p>
      </div>
    </section>
  {/if}

  <section class="card" data-testid="platform-card" aria-labelledby="platform-head">
    <h2 class="t" id="platform-head">{HEAD[platform]}</h2>
    {@render steps(platform, true)}
  </section>

  <h2 class="section-title sec">Other devices</h2>
  {#each others as p (p)}
    <details class="card other">
      <summary>{OTHER[p]}</summary>
      {@render steps(p, false)}
    </details>
  {/each}
</div>

<style>
  @media (min-width: 700px) {
    .page { max-width: var(--col); margin: 0 auto; }
  }
  .top { display: flex; align-items: center; gap: 4px; padding: 8px 8px 0; }
  .top h1 { font-family: var(--font-display); font-size: 22px; font-weight: 700; letter-spacing: -0.01em; }
  .back { width: 48px; height: 48px; display: flex; align-items: center; justify-content: center; }
  .sec { margin: 24px 16px 8px; }
  .card {
    margin: 12px 16px 0; background: var(--surface-2); border-radius: 8px; padding: 16px;
    display: flex; flex-direction: column; gap: 12px; color: var(--text-2);
  }
  .card.done { flex-direction: row; align-items: center; gap: 12px; }
  .txt { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
  .t { font-size: 15px; font-weight: 600; color: var(--text); }
  .s, .note { margin: 0; font-size: 13px; line-height: 1.5; color: var(--muted); }
  .ico {
    width: 40px; height: 40px; flex: none; border-radius: 8px; background: var(--chip);
    color: var(--dim); display: flex; align-items: center; justify-content: center;
  }
  .ico.ok { color: var(--ok); }
  .steps { margin: 0; padding-left: 22px; display: flex; flex-direction: column; gap: 8px; font-size: 14px; line-height: 1.5; }
  .steps b { color: var(--text); }
  .inline { display: inline-block; vertical-align: text-bottom; color: var(--accent-text); }
  .install { height: 48px; width: 100%; }
  .native { display: flex; flex-direction: column; gap: 12px; }
  .sub { margin: 0; font-size: 14px; font-weight: 600; color: var(--text); }
  code { font-size: 13px; color: var(--text); overflow-wrap: anywhere; }
  details.other { gap: 0; }
  summary {
    min-height: 48px; display: flex; align-items: center; cursor: pointer;
    font-size: 15px; font-weight: 600; color: var(--text);
  }
  details.other[open] summary { margin-bottom: 12px; }
  summary { justify-content: space-between; list-style: none; }
  summary::-webkit-details-marker { display: none; }
  /* a chevron that points down when closed and up when open, so the card reads as expandable */
  summary::after {
    content: ""; width: 8px; height: 8px; margin-right: 4px; flex: none;
    border-right: 2px solid var(--muted); border-bottom: 2px solid var(--muted);
    transform: rotate(45deg); transition: transform 0.15s;
  }
  details.other[open] summary::after { transform: rotate(-135deg); }
</style>
