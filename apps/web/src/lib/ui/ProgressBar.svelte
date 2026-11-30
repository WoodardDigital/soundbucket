<script lang="ts">
/** Thin progress line. Decorative unless `label` is given. */
let {
  pct,
  height = 4,
  track = "rgba(0,0,0,0.45)",
  color = "var(--accent)",
  label,
}: { pct: number; height?: number; track?: string; color?: string; label?: string } = $props();
const p = $derived(Math.min(100, Math.max(0, pct)));
</script>

<span
  class="bar"
  style="height: {height}px; background: {track}"
  role={label ? "progressbar" : undefined}
  aria-label={label}
  aria-valuemin={label ? 0 : undefined}
  aria-valuemax={label ? 100 : undefined}
  aria-valuenow={label ? Math.round(p) : undefined}
>
  <span style="display: block; height: {height}px; width: {p}%; background: {color}"></span>
</span>

<style>
  .bar {
    display: block;
    width: 100%;
    overflow: hidden;
  }
</style>
