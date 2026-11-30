<script lang="ts">
import Icon from "./Icon.svelte";
</script>

<!-- Classic theme: the round play button on a tile's art. Decorative; the tile is the link. -->
<span class="play" aria-hidden="true"><Icon name="play" size={22} /></span>

<style>
  .play {
    display: none;
    position: absolute;
    right: 12px;
    bottom: 12px;
    width: 44px;
    height: 44px;
    border-radius: 50%;
    background: var(--surface);
    color: var(--accent-text);
    align-items: center;
    justify-content: center;
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.3);
  }
  :global(:root[data-theme="classic"]) .play {
    display: flex;
  }
</style>
