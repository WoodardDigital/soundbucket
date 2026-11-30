<script lang="ts">
let { album }: { album: { id: string; title: string } } = $props();
</script>

<a href="/music/albums/{album.id}">{album.title}</a>
