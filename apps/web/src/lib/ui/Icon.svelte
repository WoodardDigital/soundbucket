<script lang="ts">
import { FILLED, ICONS } from "./icons";

let { name, size = 24, label }: { name: string; size?: number; label?: string } = $props();

const body = $derived(FILLED[name] ?? ICONS[name] ?? "");
</script>

<svg
  class="ic"
  viewBox="0 0 24 24"
  style="width: {size}px; height: {size}px"
  role={label ? "img" : undefined}
  aria-label={label}
  aria-hidden={label ? undefined : "true"}
>
  {@html body}
</svg>
