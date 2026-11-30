package com.woodarddigital.soundbucket.music

import com.woodarddigital.soundbucket.core.model.Pin
import com.woodarddigital.soundbucket.home.PinToHomeMoreButton
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.woodarddigital.soundbucket.core.model.RadioSeed
import androidx.hilt.navigation.compose.hiltViewModel
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewModelScope
import com.woodarddigital.soundbucket.core.data.MusicRepository
import com.woodarddigital.soundbucket.core.data.RefreshResult
import com.woodarddigital.soundbucket.core.designsystem.SbDimens
import com.woodarddigital.soundbucket.core.designsystem.SbScreenScaffold
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.designsystem.albumCount
import com.woodarddigital.soundbucket.core.designsystem.gridColumns
import com.woodarddigital.soundbucket.core.designsystem.rememberSbWidthClass
import com.woodarddigital.soundbucket.core.designsystem.songCount
import com.woodarddigital.soundbucket.core.model.ArtistDetail
import com.woodarddigital.soundbucket.core.network.CoverSize
import dagger.hilt.android.lifecycle.HiltViewModel
import javax.inject.Inject
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flowOf
import com.woodarddigital.soundbucket.shell.NetworkMonitor
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch

private object OnlineAlways : NetworkMonitor {
    override val online: kotlinx.coroutines.flow.Flow<Boolean> = flowOf(true)
}

data class ArtistUiState(
    val load: DetailState<ArtistDetail> = DetailState.Loading,
    val refreshing: Boolean = false,
)

@HiltViewModel
class ArtistViewModel @Inject constructor(
    private val repo: MusicRepository,
    handle: SavedStateHandle,
    network: NetworkMonitor,
) : ViewModel() {
    /** For tests that do not care about connectivity: always online. */
    constructor(repo: MusicRepository, handle: SavedStateHandle) : this(repo, handle, OnlineAlways)

    private val id: String = checkNotNull(handle["id"])
    private val result = MutableStateFlow<RefreshResult?>(null)
    private val refreshing = MutableStateFlow(false)

    val state: StateFlow<ArtistUiState> = combine(
        repo.observeArtist(id), result, refreshing, network.online.distinctUntilChanged(), repo.observeDownloadedAlbums(),
    ) { detail0, res, busy, online, downloaded ->
        // Offline, the avatar uses a downloaded album's cover (the cover of an album that is not downloaded may not be on the phone).
        val detail = detail0?.copy(artist = withArtistCover(detail0.artist, offline = !online, downloaded = downloaded))
        // The artist row from the Artists list has no albums until its own page was fetched.
        val usable = detail?.takeIf {
            it.albums.isNotEmpty() || it.appearsOn.isNotEmpty() || res is RefreshResult.Ok ||
                (it.artist.albumCount == 0 && it.artist.trackCount == 0)
        }
        ArtistUiState(detailState(usable, res, "artist", "Couldn't load this artist"), busy)
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), ArtistUiState())

    init {
        load(force = false)
    }

    private fun load(force: Boolean) {
        viewModelScope.launch {
            refreshing.value = force
            result.value = repo.refreshArtist(id, force)
            refreshing.value = false
        }
    }

    fun refresh() = load(force = true)

    fun retry() {
        result.value = null
        load(force = true)
    }
}

@Composable
fun ArtistScreen(onBack: () -> Unit, onAlbum: (String) -> Unit, viewModel: ArtistViewModel = hiltViewModel()) {
    val state by viewModel.state.collectAsStateWithLifecycle()
    ArtistContent(state, onBack, onAlbum, viewModel::refresh, viewModel::retry)
}

@Composable
fun ArtistContent(
    state: ArtistUiState,
    onBack: () -> Unit,
    onAlbum: (String) -> Unit,
    onRefresh: () -> Unit,
    onRetry: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val c = SbTheme.colors
    SbScreenScaffold(
        "Artist", modifier, onBack = onBack,
        actions = { (state.load as? DetailState.Ready)?.data?.let { PinToHomeMoreButton(Pin.artist(it.artist.id), it.artist.name) } },
        onRefresh = onRefresh, refreshing = state.refreshing,
    ) {
        when (val load = state.load) {
            is DetailState.Ready -> {
                val d = load.data
                Column(Modifier.fillMaxSize()) {
                MusicNoticeBanner(load.notice)
                LazyVerticalGrid(
                    columns = GridCells.Fixed(gridColumns(rememberSbWidthClass())),
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(start = SbDimens.screenPadding, end = SbDimens.screenPadding, bottom = 24.dp),
                    horizontalArrangement = Arrangement.spacedBy(SbDimens.gap),
                    verticalArrangement = Arrangement.spacedBy(SbDimens.gap),
                ) {
                    full("hero") {
                        Column(Modifier.fillMaxWidth().padding(top = 8.dp, bottom = 8.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                            ArtistAvatar(d.artist.name, d.artist.avatarCover(), 140.dp, CoverSize.Full)
                            Text(
                                d.artist.name,
                                Modifier.padding(horizontal = 16.dp, vertical = 12.dp),
                                color = c.text,
                                style = MaterialTheme.typography.headlineSmall,
                                textAlign = TextAlign.Center,
                            )
                            Text("${albumCount(d.artist.albumCount)} · ${songCount(d.artist.trackCount)}", color = c.muted, style = MaterialTheme.typography.bodyMedium)
                            StartRadioButton(RadioSeed("artist", d.artist.id), Modifier.padding(top = 12.dp))
                        }
                    }
                    full("albums-h") { GridHeader("Albums") }
                    if (d.albums.isEmpty()) {
                        full("albums-empty") { MutedLine("No albums.") }
                    } else {
                        items(d.albums, key = { "a:${it.id}" }) { a ->
                            MusicAlbumCard(a, { onAlbum(a.id) })
                        }
                    }
                    if (d.appearsOn.isNotEmpty()) {
                        full("appears-h") { GridHeader("Appears on") }
                        items(d.appearsOn, key = { "o:${it.id}" }) { a ->
                            MusicAlbumCard(a, { onAlbum(a.id) })
                        }
                    }
                }
                }
            }
            else -> MusicDetailStatus(
                load, onRetry, onBack,
                notFound = "Artist not found",
                offlineBody = "This artist isn't saved on this phone.",
            )
        }
    }
}
