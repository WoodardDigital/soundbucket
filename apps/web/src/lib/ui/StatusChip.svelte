<script lang="ts" module>
/** Connection state for Google Drive connections and libraries (PHASE6-SPEC 6b.1). */
export type DriveState = "connected" | "needs_reconnect" | "disconnected";

/** Map a server status string (`pending`, `connected`, `needs_reconnect`, `revoked`) to a chip state. */
export function toDriveState(status: string | null | undefined): DriveState {
  if (status === "connected") return "connected";
  if (status === "needs_reconnect") return "needs_reconnect";
  return "disconnected";
}
</script>

<script lang="ts">
let { state }: { state: DriveState } = $props();

const LABEL: Record<DriveState, string> = {
  connected: "Connected",
  needs_reconnect: "Needs reconnect",
  disconnected: "Disconnected",
};
</script>

<span class="chip {state}" data-state={state}>
  <span class="dot" aria-hidden="true"></span>{LABEL[state]}
</span>

<style>
  .chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-height: 26px;
    padding: 0 10px;
    border-radius: 13px;
    background: var(--chip);
    color: var(--text-2);
    font-size: 12px;
    font-weight: 600;
    white-space: nowrap;
  }
  .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--muted);
  }
  .connected .dot {
    background: var(--ok);
  }
  .needs_reconnect {
    color: var(--warn-text, var(--text));
  }
  .needs_reconnect .dot {
    background: var(--warn);
  }
</style>
