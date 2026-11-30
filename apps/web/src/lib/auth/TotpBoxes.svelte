<script lang="ts">
/**
 * Six single-digit boxes for a TOTP code. Auto-advances, accepts a pasted 6-digit code, uses the
 * numeric keyboard, and calls `oncomplete(code)` when the sixth digit is filled.
 * Props: oncomplete(code), disabled, invalid, autofocus.
 * Exports (via bind:this): clear() empties the boxes and refocuses the first one.
 */
let {
  oncomplete,
  disabled = false,
  invalid = false,
  autofocus = true,
}: {
  oncomplete: (code: string) => void;
  disabled?: boolean;
  invalid?: boolean;
  autofocus?: boolean;
} = $props();

let digits = $state<string[]>(["", "", "", "", "", ""]);
let inputs: HTMLInputElement[] = [];

export function clear(): void {
  digits = ["", "", "", "", "", ""];
  inputs[0]?.focus();
}

function finish(): void {
  if (digits.every((d) => d !== "")) oncomplete(digits.join(""));
}

function fill(start: number, raw: string): void {
  const chars = raw
    .replace(/\D/g, "")
    .slice(0, 6 - start)
    .split("");
  if (chars.length === 0) return;
  const next = [...digits];
  chars.forEach((c, k) => {
    next[start + k] = c;
  });
  digits = next;
  inputs[Math.min(start + chars.length, 5)]?.focus();
  finish();
}

function onInput(i: number, e: Event) {
  const el = e.currentTarget as HTMLInputElement;
  const raw = el.value;
  if (!raw.replace(/\D/g, "")) {
    digits[i] = "";
    el.value = "";
    return;
  }
  // Normalise the element value first so a rejected paste never leaves stray text behind.
  el.value = digits[i] ?? "";
  fill(i, raw);
}

function onPaste(i: number, e: ClipboardEvent) {
  e.preventDefault();
  const text = e.clipboardData?.getData("text") ?? "";
  // A full code always replaces from the first box.
  const clean = text.replace(/\D/g, "");
  fill(clean.length >= 6 ? 0 : i, clean);
}

function onKeydown(i: number, e: KeyboardEvent) {
  if (e.key === "Backspace" && !digits[i] && i > 0) {
    e.preventDefault();
    digits[i - 1] = "";
    inputs[i - 1]?.focus();
  } else if (e.key === "ArrowLeft" && i > 0) {
    e.preventDefault();
    inputs[i - 1]?.focus();
  } else if (e.key === "ArrowRight" && i < 5) {
    e.preventDefault();
    inputs[i + 1]?.focus();
  }
}

$effect(() => {
  if (autofocus) inputs[0]?.focus();
});
</script>

<div class="boxes" role="group" aria-label="6-digit code">
  {#each digits as d, i (i)}
    <input
      bind:this={inputs[i]}
      class="box mono"
      class:invalid
      type="text"
      inputmode="numeric"
      pattern="[0-9]*"
      autocomplete={i === 0 ? "one-time-code" : "off"}
      maxlength={i === 0 ? 6 : 2}
      aria-label={`Digit ${i + 1} of 6`}
      {disabled}
      value={d}
      oninput={(e) => onInput(i, e)}
      onpaste={(e) => onPaste(i, e)}
      onkeydown={(e) => onKeydown(i, e)}
      onfocus={(e) => (e.currentTarget as HTMLInputElement).select()}
    />
  {/each}
</div>

<style>
  .boxes {
    display: flex;
    gap: 8px;
  }
  .box {
    flex: 1;
    min-width: 0;
    height: 56px;
    border-radius: 10px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text);
    font-size: 24px;
    font-weight: 600;
    text-align: center;
    padding: 0;
  }
  .box:focus {
    border-color: var(--accent);
  }
  .box.invalid {
    border-color: var(--danger-border);
  }
  .box:disabled {
    opacity: 0.5;
  }
</style>
