package com.woodarddigital.soundbucket.music

import com.woodarddigital.soundbucket.core.data.LibraryOnline
import com.woodarddigital.soundbucket.core.data.LibraryWriter
import com.woodarddigital.soundbucket.core.data.MeSnapshot
import com.woodarddigital.soundbucket.core.data.NAME_TAKEN_TEXT
import com.woodarddigital.soundbucket.core.data.Online
import com.woodarddigital.soundbucket.core.data.WriteResult
import com.woodarddigital.soundbucket.core.model.AlbumSummary
import com.woodarddigital.soundbucket.core.model.DiscoverResult
import com.woodarddigital.soundbucket.core.model.MeLibrary
import com.woodarddigital.soundbucket.core.model.PlaylistDetail
import com.woodarddigital.soundbucket.core.model.PlaylistSummary
import com.woodarddigital.soundbucket.core.model.PodcastCreateRequest
import com.woodarddigital.soundbucket.core.model.YoutubePodcastCreateRequest
import com.woodarddigital.soundbucket.core.model.YoutubeCreated
import com.woodarddigital.soundbucket.core.model.YoutubeResolved
import com.woodarddigital.soundbucket.core.model.PodcastDetail
import com.woodarddigital.soundbucket.core.model.PodcastPatchRequest
import com.woodarddigital.soundbucket.core.model.SmartPreviewResponse
import com.woodarddigital.soundbucket.core.model.SmartRules
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.runBlocking

/** A writer that records what the screens asked for. A name in [takenNames] is refused as the real one would. */
class RecordingWriter(var takenNames: Set<String> = emptySet()) : LibraryWriter {
    val calls = mutableListOf<String>()
    override val failures: SharedFlow<String> = MutableSharedFlow()

    private fun name(n: String): WriteResult? = if (n.trim().lowercase() in takenNames.map { it.lowercase() }) WriteResult.Rejected(NAME_TAKEN_TEXT) else null

    override suspend fun setLiked(trackIds: List<String>, liked: Boolean): WriteResult { calls += "like:${trackIds.joinToString(",")}:$liked"; return WriteResult.Ok() }
    override suspend fun createPlaylist(name: String, trackIds: List<String>, albumId: String?): WriteResult =
        name(name) ?: run { calls += "create:${name.trim()}:${trackIds.joinToString(",")}:${albumId ?: ""}"; WriteResult.Ok("local-1") }
    override suspend fun createSmartPlaylist(name: String, rules: SmartRules): WriteResult =
        name(name) ?: run { calls += "createSmart:${name.trim()}:${rules.rules.size}"; WriteResult.Ok("local-2") }
    override suspend fun renamePlaylist(id: String, name: String): WriteResult = name(name) ?: run { calls += "rename:$id:${name.trim()}"; WriteResult.Ok(id) }
    override suspend fun deletePlaylist(id: String): WriteResult { calls += "delete:$id"; return WriteResult.Ok(id) }
    override suspend fun addToPlaylist(id: String, trackIds: List<String>, albumId: String?): WriteResult {
        calls += "add:$id:${trackIds.joinToString(",")}:${albumId ?: ""}"; return WriteResult.Ok(id)
    }
    override suspend fun removeFromPlaylist(id: String, trackId: String): WriteResult { calls += "remove:$id:$trackId"; return WriteResult.Ok(id) }
    override suspend fun reorderPlaylist(id: String, visibleOrder: List<String>): WriteResult { calls += "order:$id:${visibleOrder.joinToString(",")}"; return WriteResult.Ok(id) }
    override suspend fun setPlaylistCover(id: String, album: AlbumSummary?): WriteResult { calls += "cover:$id:${album?.id}"; return WriteResult.Ok(id) }
    override suspend fun updateSmartPlaylist(id: String, name: String, rules: SmartRules): WriteResult =
        name(name) ?: run { calls += "updateSmart:$id:${name.trim()}:${rules.rules.size}"; WriteResult.Ok(id) }
    override suspend fun setFollowed(podcastId: String, followed: Boolean): WriteResult { calls += "follow:$podcastId:$followed"; return WriteResult.Ok(podcastId) }
    override suspend fun setEpisodePinned(episodeId: String, pinned: Boolean): WriteResult { calls += "pin:$episodeId:$pinned"; return WriteResult.Ok(episodeId) }
    override suspend fun setMusicAutoplay(enabled: Boolean): WriteResult { calls += "autoplay:$enabled"; return WriteResult.Ok() }
    override suspend fun setHomeEpisodesHidden(episodeIds: List<String>, hidden: Boolean): WriteResult {
        calls += "homeHide:${episodeIds.joinToString(",")}:$hidden"; return WriteResult.Ok()
    }
}

/** Answers the server-only calls from fields a test sets. */
class FakeOnline : LibraryOnline {
    val calls = mutableListOf<String>()
    var preview: Online<SmartPreviewResponse> = Online.Ok(SmartPreviewResponse(0, emptyList()))
    var albums: Online<List<AlbumSummary>> = Online.Ok(emptyList())
    var discover: Online<List<DiscoverResult>> = Online.Ok(emptyList())
    var create: (PodcastCreateRequest) -> Online<PodcastDetail> = { Online.Failed(500, "internal_error", "x") }
    var patch: Online<PodcastDetail> = Online.Failed(500, "internal_error", "x")
    var delete: Online<Unit> = Online.Ok(Unit)
    var refresh: Online<Unit> = Online.Ok(Unit)
    var clear: Online<Int> = Online.Ok(2)
    var created: PodcastCreateRequest? = null
    var youtubeEnabled: Online<Boolean> = Online.Ok(false)
    var resolved: Online<YoutubeResolved> = Online.Failed(404, "not_found", "x")
    var createYoutube: (YoutubePodcastCreateRequest) -> Online<YoutubeCreated> = { Online.Failed(500, "internal_error", "x") }
    var resolvedLibrary: String? = null
    var createdYoutube: YoutubePodcastCreateRequest? = null
    var patched: PodcastPatchRequest? = null

    override suspend fun previewSmart(rules: SmartRules): Online<SmartPreviewResponse> { calls += "preview:${rules.rules.size}"; return preview }
    override suspend fun freezePlaylist(id: String): Online<PlaylistDetail> { calls += "freeze:$id"; return Online.Ok(PlaylistDetail(id = "saved", name = "Mix (saved)")) }
    override suspend fun reshufflePlaylist(id: String): Online<PlaylistDetail> { calls += "reshuffle:$id"; return Online.Ok(PlaylistDetail(id = id, name = "Mix")) }
    override suspend fun searchAlbums(query: String): Online<List<AlbumSummary>> { calls += "albums:$query"; return albums }
    override suspend fun discoverPodcasts(query: String): Online<List<DiscoverResult>> { calls += "discover:$query"; return discover }
    override suspend fun createPodcast(request: PodcastCreateRequest): Online<PodcastDetail> { created = request; calls += "create:${request.feedUrl}"; return create(request) }
    override suspend fun patchPodcast(id: String, request: PodcastPatchRequest): Online<PodcastDetail> { patched = request; calls += "patch:$id"; return patch }
    override suspend fun deletePodcast(id: String, deletePreserved: Boolean): Online<Unit> { calls += "delete:$id:$deletePreserved"; return delete }
    override suspend fun refreshPodcast(id: String): Online<Unit> { calls += "refresh:$id"; return refresh }
    override suspend fun clearPreserved(id: String, includePinned: Boolean): Online<Int> { calls += "clear:$id:$includePinned"; return clear }
    override suspend fun youtubeEnabled(): Online<Boolean> { return youtubeEnabled }
    override suspend fun resolveYoutube(input: String, libraryId: String?): Online<YoutubeResolved> { calls += "youtube_resolve:$input"; resolvedLibrary = libraryId; return resolved }
    override suspend fun createYoutubePodcast(request: YoutubePodcastCreateRequest): Online<YoutubeCreated> { createdYoutube = request; calls += "youtube_create:${request.source.id}"; return createYoutube(request) }
}

/** A [LibraryUi] over in-memory state: liked ids, playlists and libraries a test sets, writes that run at once. */
class FakeLibraryUi(
    liked: Set<String> = emptySet(),
    playlists: List<PlaylistSummary> = emptyList(),
    offline: Boolean = false,
    account: MeSnapshot = MeSnapshot(),
    val writer: RecordingWriter = RecordingWriter(),
    val onlineFake: FakeOnline = FakeOnline(),
    var containing: Set<String> = emptySet(),
    musicLibraries: List<MeLibrary> = emptyList(),
    podcastLibraries: List<MeLibrary> = emptyList(),
    autoplayOn: Boolean = true,
) : LibraryUi {
    override val likedIds: MutableStateFlow<Set<String>> = MutableStateFlow(liked)
    override val playlists: Flow<List<PlaylistSummary>> = MutableStateFlow(playlists)
    override val musicLibraries: Flow<List<MeLibrary>> = MutableStateFlow(musicLibraries)
    override val podcastLibraries: Flow<List<MeLibrary>> = MutableStateFlow(podcastLibraries)
    override val account: Flow<MeSnapshot> = MutableStateFlow(account)
    override val autoplay: StateFlow<Boolean> = MutableStateFlow(autoplayOn)
    override val offline: StateFlow<Boolean> = MutableStateFlow(offline)
    override val online: LibraryOnline = onlineFake
    val said = mutableListOf<String>()

    override fun playlistsContaining(trackId: String): Flow<Set<String>> = flowOf(containing)

    override fun write(block: suspend LibraryWriter.() -> WriteResult, onResult: (WriteResult) -> Unit) {
        onResult(runBlocking { block(writer) })
    }

    override fun say(message: String) {
        said += message
    }
}
