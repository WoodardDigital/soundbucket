<script lang="ts">
/**
 * Shows recovery codes once, with Copy, Download (.txt, client side) and an "I saved these codes"
 * checkbox that gates the finish button.
 * Props: codes (string[]), onfinish() (called by the Finish button, enabled only after the box is
 * ticked), finishLabel (default "Continue"), busy (disables Finish).
 */
import Icon from "$lib/ui/Icon.svelte";

let {
  codes,
  onfinish,
  finishLabel = "Continue",
  busy = false,
}: { codes: string[]; onfinish: () => void; finishLabel?: string; busy?: boolean } = $props();

let saved = $state(false);
let copied = $state(false);

async function copy() {
  try {
    await navigator.clipboard.writeText(codes.join("\n"));
    copied = true;
    setTimeout(() => (copied = false), 2000);
  } catch {
    // clipboard unavailable: the codes are selectable on screen
  }
}

function download() {
  const text = `SoundBucket recovery codes\nEach code works once.\n\n${codes.join("\n")}\n`;
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = "soundbucket-recovery-codes.txt";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
</script>

<p class="note">
  Each code works once if you lose your authenticator. Store them somewhere safe. They will not be
  shown again.
</p>
<ul class="codes mono" aria-label="Recovery codes">
  {#each codes as c (c)}
    <li>{c}</li>
  {/each}
</ul>
<div class="actions">
  <button type="button" class="act" onclick={copy}>
    <Icon name="copy" size={18} />{copied ? "Copied" : "Copy"}
  </button>
  <button type="button" class="act" onclick={download}>
    <Icon name="download" size={18} />Download
  </button>
</div>
<label class="saved">
  <input type="checkbox" bind:checked={saved} />
  <span>I saved these codes</span>
</label>
<div class="footer">
  <button type="button" class="btn-primary" disabled={!saved || busy} onclick={onfinish}>
    {finishLabel}
  </button>
</div>

<style>
  .note {
    margin-top: 20px;
    font-size: 13px;
    line-height: 1.5;
    color: var(--muted);
  }
  .codes {
    list-style: none;
    margin: 14px 0 0;
    padding: 14px;
    border-radius: 10px;
    background: var(--surface);
    border: 1px solid var(--border);
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 10px 12px;
    font-size: 14px;
    letter-spacing: 0.02em;
    user-select: all;
  }
  .actions {
    display: flex;
    gap: 8px;
    margin-top: 12px;
  }
  .act {
    flex: 1;
    height: 48px;
    border-radius: 10px;
    border: 1px solid var(--border);
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    font-size: 14px;
    font-weight: 600;
  }
  .saved {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 12px;
    min-height: 48px;
    font-size: 14px;
    font-weight: 600;
    cursor: pointer;
  }
  .saved input {
    width: 22px;
    height: 22px;
    margin: 0;
    accent-color: var(--accent);
  }
  .footer {
    margin-top: 16px;
  }
</style>
