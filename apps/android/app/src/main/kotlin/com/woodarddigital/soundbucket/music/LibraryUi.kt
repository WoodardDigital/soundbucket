package com.woodarddigital.soundbucket.music

import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.lifecycle.ViewModel
import com.woodarddigital.soundbucket.core.data.LibraryOnline
import com.woodarddigital.soundbucket.core.data.LibraryWriter
import com.woodarddigital.soundbucket.core.data.MeRepository
import com.woodarddigital.soundbucket.core.data.MeSnapshot
import com.woodarddigital.soundbucket.core.data.MusicRepository
import com.woodarddigital.soundbucket.core.data.WriteResult
import com.woodarddigital.soundbucket.core.model.MeLibrary
import com.woodarddigital.soundbucket.core.model.PlaylistSummary
import com.woodarddigital.soundbucket.podcasts.NoSkipUi
import com.woodarddigital.soundbucket.podcasts.RepositorySkipUi
import com.woodarddigital.soundbucket.podcasts.SkipUi
import com.woodarddigital.soundbucket.shell.NetworkMonitor
import com.woodarddigital.soundbucket.core.data.SkipRepository
import dagger.hilt.android.lifecycle.HiltViewModel
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * What the music and podcast screens need to change things: the liked ids (for hearts), the playlists, the writes
 * (which update Room at once and sync later), the calls that need the server, and one place to say something to the
 * person. Screens read it from [LocalLibraryUi] (as they read the player from `LocalPlayerUi`), so no view model changes
 * and screenshot tests supply a fake.
 */
interface LibraryUi {
    val likedIds: StateFlow<Set<String>>
    val playlists: Flow<List<PlaylistSummary>>
    val musicLibraries: Flow<List<MeLibrary>>
    val podcastLibraries: Flow<List<MeLibrary>>

    /** The cached account: who it is, its libraries and roles, and whether podcasts are on. */
    val account: Flow<MeSnapshot>

    /** The "Autoplay similar music" setting; on unless the account turned it off. */
    val autoplay: StateFlow<Boolean>

    /** True while the phone has no network (radio and the live preview need one). */
    val offline: StateFlow<Boolean>
    val online: LibraryOnline

    /** The member's skip modes (settings, a show's Skipping card). Previews and tests keep the default, which shows nothing. */
    val skip: SkipUi get() = NoSkipUi

    /** Playlists that already hold [trackId]. */
    fun playlistsContaining(trackId: String): Flow<Set<String>>

    /**
     * Runs a write on the app's own scope, so a sheet closing never cancels it half way, then hands the result to
     * [onResult] on the main thread.
     */
    fun write(block: suspend LibraryWriter.() -> WriteResult, onResult: (WriteResult) -> Unit = {})

    /** Shows a line at the bottom of the screen. */
    fun say(message: String)
}

/** The default (previews and screenshots): nothing is liked, nothing is written. */
object NoLibraryUi : LibraryUi {
    override val likedIds: StateFlow<Set<String>> = MutableStateFlow(emptySet())
    override val playlists: Flow<List<PlaylistSummary>> = flowOf(emptyList())
    override val musicLibraries: Flow<List<MeLibrary>> = flowOf(emptyList())
    override val podcastLibraries: Flow<List<MeLibrary>> = flowOf(emptyList())
    override val account: Flow<MeSnapshot> = flowOf(MeSnapshot())
    override val autoplay: StateFlow<Boolean> = MutableStateFlow(true)
    override val offline: StateFlow<Boolean> = MutableStateFlow(false)
    override val online: LibraryOnline get() = throw UnsupportedOperationException("no server in previews")
    override fun playlistsContaining(trackId: String): Flow<Set<String>> = flowOf(emptySet())
    override fun write(block: suspend LibraryWriter.() -> WriteResult, onResult: (WriteResult) -> Unit) = Unit
    override fun say(message: String) = Unit
}

val LocalLibraryUi = staticCompositionLocalOf<LibraryUi> { NoLibraryUi }

/** Where a track menu sends the person: set by the shell, which owns the navigation controller. */
class MusicNav(val onAlbum: (String) -> Unit = {}, val onArtist: (String) -> Unit = {}, val onPlaylist: (String) -> Unit = {})

val LocalMusicNav = staticCompositionLocalOf { MusicNav() }

@Composable
fun LibraryUi.collectLiked(): Set<String> = likedIds.collectAsState().value

@Composable
fun LibraryUi.collectOffline(): Boolean = offline.collectAsState().value

/** The real [LibraryUi]. Its scope lives as long as the app. */
@Singleton
class AppLibraryUi @Inject constructor(
    private val writer: LibraryWriter,
    override val online: LibraryOnline,
    private val music: MusicRepository,
    private val me: MeRepository,
    network: NetworkMonitor,
    skipRepository: SkipRepository,
) : LibraryUi {
    override val skip: SkipUi = RepositorySkipUi(skipRepository)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val messages = MutableSharedFlow<String>(extraBufferCapacity = 16)

    /** Lines to show (a refused write, a result): the shell turns them into a snackbar. */
    val lines: SharedFlow<String> = messages

    override val likedIds: StateFlow<Set<String>> =
        music.observeLikedIds().stateIn(scope, SharingStarted.Eagerly, emptySet())
    override val playlists: Flow<List<PlaylistSummary>> = music.observePlaylists()
    override val musicLibraries: Flow<List<MeLibrary>> = me.snapshot.map { it.musicLibraries }
    override val podcastLibraries: Flow<List<MeLibrary>> = me.snapshot.map { it.podcastLibraries }
    override val account: Flow<MeSnapshot> = me.snapshot
    override val autoplay: StateFlow<Boolean> =
        me.snapshot.map { it.preferences.musicAutoplay ?: true }.stateIn(scope, SharingStarted.Eagerly, true)
    override val offline: StateFlow<Boolean> =
        network.online.map { !it }.stateIn(scope, SharingStarted.Eagerly, false)

    init {
        scope.launch { writer.failures.collect { messages.emit(it) } }
    }

    override fun playlistsContaining(trackId: String): Flow<Set<String>> = music.observePlaylistsContaining(trackId)

    override fun write(block: suspend LibraryWriter.() -> WriteResult, onResult: (WriteResult) -> Unit) {
        scope.launch {
            val result = block(writer)
            withContext(Dispatchers.Main) { onResult(result) }
        }
    }

    override fun say(message: String) {
        messages.tryEmit(message)
    }
}

/** Hands the singleton [AppLibraryUi] to the shell (a view model so Hilt builds it). */
@HiltViewModel
class LibraryUiViewModel @Inject constructor(val ui: AppLibraryUi) : ViewModel()

/** Shows what the app has to say (a write the server refused, "Added to ...") as a snackbar above the mini player. */
@Composable
fun androidx.compose.foundation.layout.BoxScope.LibraryMessages(ui: AppLibraryUi) {
    val host = remember { androidx.compose.material3.SnackbarHostState() }
    androidx.compose.runtime.LaunchedEffect(ui) {
        ui.lines.collect { line ->
            host.currentSnackbarData?.dismiss()
            host.showSnackbar(line)
        }
    }
    val c = com.woodarddigital.soundbucket.core.designsystem.SbTheme.colors
    androidx.compose.material3.SnackbarHost(
        host,
        androidx.compose.ui.Modifier.align(androidx.compose.ui.Alignment.BottomCenter)
            .padding(bottom = 140.dp, start = 8.dp, end = 8.dp),
    ) { data ->
        androidx.compose.material3.Snackbar(
            data, containerColor = c.surface2, contentColor = c.text,
            shape = androidx.compose.foundation.shape.RoundedCornerShape(8.dp),
        )
    }
}
