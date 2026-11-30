<script lang="ts">
import Icon from "../ui/Icon.svelte";
import { LIKES_OFFLINE_HINT, likes } from "./likes.svelte";

/** The heart toggle of one song (Phase 8b.1): filled when liked, disabled offline with the hint. */
let { trackId, size = 20 }: { trackId: string; size?: number } = $props();

const liked = $derived(likes.has(trackId));
const canEdit = $derived(likes.canEdit);
</script>

<button
  class="heart"
  class:on={liked}
  aria-pressed={liked}
  aria-label={liked ? "Remove from Liked Songs" : "Like"}
  title={canEdit ? undefined : LIKES_OFFLINE_HINT}
  disabled={!canEdit}
  onclick={() => void likes.toggle(trackId)}
>
  <Icon name={liked ? "heart-filled" : "heart"} {size} />
</button>

<style>
  .heart {
    width: 44px;
    height: 48px;
    flex: none;
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--muted);
  }
  .heart.on {
    color: var(--accent-text);
  }
  .heart:disabled {
    opacity: 0.45;
  }
</style>
