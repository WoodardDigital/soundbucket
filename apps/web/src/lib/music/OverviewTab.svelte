<script lang="ts">
import AlbumsTab from "./AlbumsTab.svelte";
import HomeRows from "./HomeRows.svelte";
import PlaylistsTab from "./PlaylistsTab.svelte";

/**
 * Music's landing view: the Home rows, then playlists (per user) over the albums grid (per library
 * switcher).
 */
let {
  libraryId = null,
  focusPlaylists = false,
}: { libraryId?: string | null; focusPlaylists?: boolean } = $props();
</script>

<HomeRows />
<PlaylistsTab focus={focusPlaylists} />
<AlbumsTab {libraryId} />
