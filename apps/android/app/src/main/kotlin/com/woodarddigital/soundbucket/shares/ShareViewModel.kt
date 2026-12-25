package com.woodarddigital.soundbucket.shares

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.woodarddigital.soundbucket.core.data.SermonsRepository
import com.woodarddigital.soundbucket.core.data.SharesRepository
import com.woodarddigital.soundbucket.core.model.ShareLimits
import com.woodarddigital.soundbucket.core.model.ShareOut
import com.woodarddigital.soundbucket.core.model.ShareStates
import com.woodarddigital.soundbucket.core.player.NoopPlayerClient
import com.woodarddigital.soundbucket.core.player.PlayKind
import com.woodarddigital.soundbucket.core.player.PlayerClient
import com.woodarddigital.soundbucket.core.player.PlayerState
import com.woodarddigital.soundbucket.core.player.PreviewRequest
import com.woodarddigital.soundbucket.core.player.PreviewState
import com.woodarddigital.soundbucket.core.player.SnippetPreview
import com.woodarddigital.soundbucket.shell.NetworkMonitor
import dagger.hilt.android.lifecycle.HiltViewModel
import javax.inject.Inject
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.launchIn
import kotlinx.coroutines.flow.onEach
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** Where the sheet is: picking a range, asking the server, waiting for the clip, or showing the link. */
/** Whether the item's length is known: a list may not carry it, and then it is read from the stream when the sheet opens. */
enum class LengthState { Known, Checking, Unknown }

enum class SharePhase { Editing, Creating, Preparing, Done, Failed }

data class ShareSheetState(
    val target: ShareTarget,
    val range: ShareRange,
    /** True when the player has this very item loaded (so "Start at current position" means something). */
    val loadedInPlayer: Boolean,
    val length: LengthState = LengthState.Known,
    val phase: SharePhase = SharePhase.Editing,
    val preview: PreviewState = PreviewState.Idle,
    /** The link, once it exists. For a book or sermon its range may be shorter than the one asked for. */
    val result: ShareOut? = null,
    val error: String? = null,
    /** Set when the polling gave up waiting but the link is valid. */
    val note: String? = null,
    /** The playlist confirm sheet's words (set only for a playlist, which has no range to pick). */
    val confirmText: String? = null,
) {
    val isPlaylist: Boolean get() = target.kind == ShareKind.Playlist

    /** The server cut a book or sermon clip short at the end of its file. */
    val clamped: Boolean get() = result != null && result.endMs < range.endMs && phase == SharePhase.Done
}

data class ShareUiState(
    val limits: ShareLimits? = null,
    val offline: Boolean = false,
    val sheet: ShareSheetState? = null,
)

/**
 * The share sheet's logic, and the [ShareUi] the screens use to open it. It lives as long as the signed-in shell: [limits]
 * (from `GET /api/shares`) say whether to show Share at all; [open] starts a sheet; closing it stops the preview and the
 * polling. Creating needs the server, so offline it says so instead of trying.
 */
@HiltViewModel
class ShareViewModel internal constructor(
    private val shares: SharesRepository,
    private val preview: SnippetPreview,
    private val player: PlayerClient = NoopPlayerClient,
    private val sermons: SermonsIsSermon = SermonsIsSermon { false },
    network: NetworkMonitor,
    private val pollMs: Long = POLL_MS,
    private val maxPolls: Int = MAX_POLLS,
) : ViewModel(), ShareUi {
    @Inject constructor(
        shares: SharesRepository,
        preview: SnippetPreview,
        player: PlayerClient,
        sermons: SermonsRepository,
        network: NetworkMonitor,
    ) : this(shares, preview, player, SermonsIsSermon { sermons.isSermon(it) }, network, POLL_MS, MAX_POLLS)

    private val _state = MutableStateFlow(ShareUiState())
    val state: StateFlow<ShareUiState> = _state.asStateFlow()

    private val _enabled = MutableStateFlow(false)
    override val enabled: StateFlow<Boolean> = _enabled.asStateFlow()

    private val _playlistEnabled = MutableStateFlow(false)
    override val playlistEnabled: StateFlow<Boolean> = _playlistEnabled.asStateFlow()

    private var poll: Job? = null
    private var create: Job? = null
    private var lengthJob: Job? = null

    init {
        network.online.onEach { online ->
            val was = _state.value.offline
            _state.update { it.copy(offline = !online) }
            if (online && (was || _state.value.limits == null)) refreshLimits()
        }.launchIn(viewModelScope)
        preview.state.onEach { p -> _state.update { s -> s.copy(sheet = s.sheet?.copy(preview = p)) } }.launchIn(viewModelScope)
    }

    /** Asks the server whether sharing is on (and the caps). A failure keeps what was known. */
    fun refreshLimits() {
        viewModelScope.launch {
            try {
                val limits = shares.mine().limits
                _state.update { it.copy(limits = limits) }
                _enabled.value = limits.enabled
                _playlistEnabled.value = limits.enabled && limits.maxPlaylistTracks > 0
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
            }
        }
    }

    override fun open(target: ShareTarget) {
        val limits = _state.value.limits ?: return
        if (!limits.enabled) return
        closeSheet()
        if (target.kind == ShareKind.Playlist) return openPlaylist(target, limits)
        val loaded = isLoaded(player.state.value, target)
        val position = if (loaded) player.positionMs() else null
        val range = ShareRange.initial(target.durationMs, limits, target.kind, position)
        val known = target.durationMs > 0
        _state.update { it.copy(sheet = ShareSheetState(target, range, loaded, if (known) LengthState.Known else LengthState.Checking)) }
        if (!known) readLength(target, limits, loaded)
    }

    /** A playlist has no range: the sheet is a confirmation with the real count, lifetime and (when it applies) the per-song cap. */
    private fun openPlaylist(target: ShareTarget, limits: ShareLimits) {
        if (limits.maxPlaylistTracks <= 0 || target.trackCount <= 0) return
        val text = ShareText.playlistConfirm(target.trackCount, limits.ttlDays, limits.maxMusicMs, target.longestSongMs)
        val range = ShareRange.initial(0, limits, ShareKind.Playlist)
        _state.update { it.copy(sheet = ShareSheetState(target, range, loadedInPlayer = false, confirmText = text)) }
    }

    /** The list data had no duration: ask the preview player for it, then build the picker. */
    private fun readLength(target: ShareTarget, limits: ShareLimits, loaded: Boolean) {
        lengthJob = viewModelScope.launch {
            val kind = if (target.kind == ShareKind.Sermon) "book" else target.kind.wire
            val d = try {
                preview.duration(PreviewRequest(kind, target.id, 0, 0))
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                null
            }
            if (d == null || d <= 0) {
                setSheet { it.copy(length = LengthState.Unknown) }
                return@launch
            }
            val position = if (loaded) player.positionMs() else null
            setSheet { it.copy(target = it.target.copy(durationMs = d), range = ShareRange.initial(d, limits, target.kind, position), length = LengthState.Known) }
        }
    }

    override fun openLoaded(state: PlayerState) {
        val kind = state.kind ?: return
        val id = when (kind) {
            PlayKind.Track -> state.trackId ?: state.mediaId
            PlayKind.Episode -> state.mediaId
            PlayKind.Book -> state.bookId ?: state.mediaId
        } ?: return
        if (state.durationMs <= 0) return
        viewModelScope.launch {
            val shareKind = when (kind) {
                PlayKind.Track -> ShareKind.Track
                PlayKind.Episode -> ShareKind.Episode
                PlayKind.Book -> if (sermons.isSermon(id)) ShareKind.Sermon else ShareKind.Book
            }
            val cover = if (kind == PlayKind.Track) state.albumId else state.coverId
            open(ShareTarget(shareKind, id, state.title, state.subtitle, state.durationMs, cover ?: state.coverId, state.coverHash))
        }
    }

    private fun isLoaded(s: PlayerState, t: ShareTarget): Boolean = when (t.kind) {
        ShareKind.Track -> s.kind == PlayKind.Track && s.trackId == t.id
        ShareKind.Episode -> s.kind == PlayKind.Episode && s.mediaId == t.id
        ShareKind.Book, ShareKind.Sermon -> s.kind == PlayKind.Book && (s.bookId ?: s.mediaId) == t.id
        ShareKind.Playlist -> false
    }

    private fun edit(block: (ShareRange) -> ShareRange) {
        _state.update { s ->
            val sheet = s.sheet ?: return@update s
            if (sheet.phase != SharePhase.Editing) return@update s
            val next = block(sheet.range)
            if (next == sheet.range) s else {
                // Whatever was previewing was another range.
                preview.stop()
                s.copy(sheet = sheet.copy(range = next, error = null))
            }
        }
    }

    fun dragStart(rawMs: Float) = edit { it.dragStart(rawMs) }
    fun dragEnd(rawMs: Float) = edit { it.dragEnd(rawMs) }
    fun nudgeStart(deltaMs: Long) = edit { it.nudgeStart(deltaMs) }
    fun nudgeEnd(deltaMs: Long) = edit { it.nudgeEnd(deltaMs) }
    fun moveWindow(startMs: Long) = edit { it.moveWindow(startMs) }

    fun startAtPosition() {
        if (_state.value.sheet?.loadedInPlayer != true) return
        val position = player.positionMs()
        edit { it.startAt(position) }
    }

    fun togglePreview() {
        val sheet = _state.value.sheet ?: return
        if (sheet.phase != SharePhase.Editing) return
        if (sheet.preview == PreviewState.Playing || sheet.preview == PreviewState.Loading) {
            preview.stop()
            return
        }
        // The main player pauses; its queue, position and history are not touched.
        player.pause()
        val t = sheet.target
        preview.play(PreviewRequest(if (t.kind == ShareKind.Sermon) "book" else t.kind.wire, t.id, sheet.range.startMs, sheet.range.endMs))
    }

    /** "Create link". */
    fun createLink() {
        val s = _state.value
        val sheet = s.sheet ?: return
        if (sheet.phase == SharePhase.Creating || sheet.phase == SharePhase.Preparing) return
        if (s.offline) {
            setSheet { it.copy(error = ShareText.Offline) }
            return
        }
        preview.stop()
        setSheet { it.copy(phase = SharePhase.Creating, error = null, note = null, result = null) }
        create?.cancel()
        create = viewModelScope.launch {
            try {
                val r = sheet.range
                // A playlist has no range, and the server refuses one.
                val made = if (sheet.isPlaylist) shares.create(sheet.target.kind.wire, sheet.target.id)
                else shares.create(sheet.target.kind.wire, sheet.target.id, r.startMs, r.endMs)
                onShare(made)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                setSheet { it.copy(phase = SharePhase.Editing, error = ShareText.error(e, it.target.kind, _state.value.limits)) }
            }
        }
    }

    private fun onShare(share: ShareOut) {
        when (share.state) {
            ShareStates.READY -> setSheet { it.copy(phase = SharePhase.Done, result = share) }
            ShareStates.FAILED -> setSheet { it.copy(phase = SharePhase.Failed, result = share, error = ShareText.failure(share.failure)) }
            else -> {
                setSheet { it.copy(phase = SharePhase.Preparing, result = share) }
                startPolling(share.id)
            }
        }
    }

    /** About once a second until the clip is ready or has failed; stops when the sheet closes. */
    private fun startPolling(id: String) {
        poll?.cancel()
        poll = viewModelScope.launch {
            var polls = 0
            while (polls < maxPolls) {
                delay(pollMs)
                polls++
                val share = try {
                    shares.get(id)
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    continue
                }
                when (share.state) {
                    ShareStates.READY -> return@launch setSheet { it.copy(phase = SharePhase.Done, result = share) }
                    ShareStates.FAILED -> return@launch setSheet { it.copy(phase = SharePhase.Failed, result = share, error = ShareText.failure(share.failure)) }
                }
            }
            // The link is valid already; the public page waits for the clip too.
            setSheet { it.copy(phase = SharePhase.Done, note = ShareText.StillPreparing) }
        }
    }

    /** Back to picking a range after a failed clip. */
    fun tryAgain() = setSheet { it.copy(phase = SharePhase.Editing, error = null, result = null, note = null) }

    fun closeSheet() {
        poll?.cancel()
        create?.cancel()
        lengthJob?.cancel()
        lengthJob = null
        poll = null
        create = null
        preview.stop()
        _state.update { it.copy(sheet = null) }
    }

    private fun setSheet(block: (ShareSheetState) -> ShareSheetState) = _state.update { s -> s.copy(sheet = s.sheet?.let(block)) }

    override fun onCleared() {
        poll?.cancel()
        preview.stop()
    }

    companion object {
        const val POLL_MS = 1_000L

        /** Two minutes of polling; the link works regardless. */
        const val MAX_POLLS = 120
    }
}

/** Is this item id a sermon (it plays through the book machinery, so the player only knows a book id). */
fun interface SermonsIsSermon {
    suspend fun isSermon(id: String): Boolean
}
