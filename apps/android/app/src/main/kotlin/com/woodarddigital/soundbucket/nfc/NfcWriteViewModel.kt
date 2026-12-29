package com.woodarddigital.soundbucket.nfc

import android.content.Context
import android.nfc.NdefMessage
import android.nfc.NfcAdapter
import android.nfc.Tag
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.woodarddigital.soundbucket.core.data.MusicRepository
import com.woodarddigital.soundbucket.core.data.SermonsRepository
import com.woodarddigital.soundbucket.core.player.PlayKind
import com.woodarddigital.soundbucket.core.player.PlayerState
import com.woodarddigital.soundbucket.core.player.RepeatChoice
import dagger.hilt.android.lifecycle.HiltViewModel
import dagger.hilt.android.qualifiers.ApplicationContext
import javax.inject.Inject
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** The owner's per-playlist setting "other accounts can use this tag". */
interface TagPlayControl {
    /** The setting as the server has it: true on, false turned off, null never set (or it can't be read). */
    suspend fun current(playlistId: String): Boolean?

    /** True when the server took the change. */
    suspend fun set(playlistId: String, on: Boolean): Boolean
}

object NoTagPlayControl : TagPlayControl {
    override suspend fun current(playlistId: String): Boolean? = null
    override suspend fun set(playlistId: String, on: Boolean) = false
}

class RoomTagPlayControl @Inject constructor(private val music: MusicRepository) : TagPlayControl {
    override suspend fun current(playlistId: String) = music.tagPlayAllowed(playlistId)
    override suspend fun set(playlistId: String, on: Boolean) = music.setTagPlay(playlistId, on)
}

/** Where the sheet is: waiting for a tag, writing to one, done, or failed (a tag is taken again only after Try again). */
enum class NfcPhase { Waiting, Writing, Done, Failed }

data class NfcSheetState(
    val target: NfcTarget,
    val repeat: RepeatChoice = RepeatChoice.Off,
    val shuffle: Boolean = false,
    val phase: NfcPhase = NfcPhase.Waiting,
    val result: WriteResult? = null,
    /**
     * Playlists only: other accounts may use the tag (the switch). On for a playlist never switched, and as the server has it
     * otherwise: an owner who turned it off keeps it off.
     */
    val othersCanUse: Boolean = true,
    /** What the server has: true, false, or null (never set, or not known: offline, an older server). */
    val othersServer: Boolean? = null,
    /** A short line under the switch when the setting could not be changed. */
    val othersNote: String? = null,
    /** Which opening of the sheet this is, so a result that arrives after it was closed and opened again is dropped. */
    val session: Long = 0,
) {
    /** The link this sheet writes, with only the options its kind has. */
    val link: PlayLink get() = PlayLink(target.kind, target.id, repeat, shuffle).normalized()

    /** True while a tag handed over will be written. */
    val listening: Boolean get() = phase == NfcPhase.Waiting

    /** True while the options can be changed. */
    val editable: Boolean get() = phase == NfcPhase.Waiting || phase == NfcPhase.Failed

    /** True for a tag the owner can share with other accounts: a playlist, but not Liked Songs (always the tapper's own). */
    val canShareWithOthers: Boolean get() = target.kind == TagKind.Playlist && target.id != LikedTagId
}

/**
 * The write sheet's logic, and the [NfcUi] screens use to open it. It lives as long as the signed-in shell. The sheet keeps
 * reader mode on for as long as it is open; a tag it hands to [onTag] is written on a background thread only while
 * [NfcSheetState.listening]. After a failure the person has to choose Try again before another tag is taken, so a bad tag left
 * on the phone is not written again and again.
 */
@HiltViewModel
class NfcWriteViewModel internal constructor(
    override val available: Boolean,
    private val packageName: String,
    private val isSermon: suspend (String) -> Boolean,
    private val writer: (Tag, NdefMessage) -> WriteResult = NdefTagWriter::write,
    private val io: CoroutineDispatcher = Dispatchers.IO,
    /** Called with a tag that was written, so the system does not treat it as a tap when the sheet closes. */
    private val afterWritten: (Tag) -> Unit = {},
    private val tagPlay: TagPlayControl = NoTagPlayControl,
) : ViewModel(), NfcUi {
    @Inject constructor(@ApplicationContext context: Context, sermons: SermonsRepository, tagPlay: RoomTagPlayControl) : this(
        NfcAdapter.getDefaultAdapter(context) != null, context.packageName, { sermons.isSermon(it) },
        tagPlay = tagPlay,
        afterWritten = { tag -> runCatching { NfcAdapter.getDefaultAdapter(context)?.ignore(tag, IGNORE_MS, null, null) } },
    )

    private var sessions = 0L

    private val _state = MutableStateFlow<NfcSheetState?>(null)
    val state: StateFlow<NfcSheetState?> = _state.asStateFlow()

    override fun open(target: NfcTarget) {
        if (!available || !PlayLink.validId(target.id)) return
        othersJob?.cancel()
        val opened = NfcSheetState(target, session = ++sessions)
        _state.value = opened
        if (opened.canShareWithOthers) {
            viewModelScope.launch {
                val server = tagPlay.current(target.id)
                _state.update { now ->
                    // Only if the person has not touched the switch yet; a turned-off setting stays off.
                    if (now?.session != opened.session || now.othersCanUse != opened.othersCanUse || now.othersServer != null) now
                    else now.copy(othersServer = server, othersCanUse = server ?: true)
                }
            }
        }
    }

    /** The "Other accounts can use this tag" switch. The server is told in the background, one call at a time. */
    fun setOthersCanUse(on: Boolean) {
        val s = _state.value ?: return
        if (!s.canShareWithOthers || !s.editable) return
        _state.update { if (it?.session == s.session) it.copy(othersCanUse = on, othersNote = null) else it }
        syncOthers(s.session, s.target.id)
    }

    private var othersJob: Job? = null

    /**
     * Makes the server match the switch: one call at a time, and after each one again if the switch moved meanwhile. A call
     * that fails puts the switch back to what the server has and says so. A result for a sheet that was closed is dropped.
     */
    private fun syncOthers(session: Long, playlistId: String) {
        if (othersJob?.isActive == true) return
        othersJob = viewModelScope.launch {
            while (true) {
                val before = _state.value ?: return@launch
                if (before.session != session) return@launch
                val wanted = before.othersCanUse
                if (before.othersServer == wanted) return@launch
                val ok = tagPlay.set(playlistId, wanted)
                var again = false
                _state.update { now ->
                    if (now == null || now.session != session) return@update now
                    if (ok) {
                        again = now.othersCanUse != wanted
                        now.copy(othersServer = wanted, othersNote = null)
                    } else {
                        // Back to what the server has; with nothing set on the server the default (on) shows.
                        now.copy(
                            othersCanUse = now.othersServer ?: true,
                            othersNote = if (wanted) NfcText.OthersOnFailed else NfcText.OthersOffFailed,
                        )
                    }
                }
                if (!again) return@launch
            }
        }
    }

    override fun openLoaded(state: PlayerState) {
        val kind = state.kind ?: return
        val id = when (kind) {
            PlayKind.Track -> state.trackId ?: state.mediaId
            PlayKind.Episode -> state.mediaId
            PlayKind.Book -> state.bookId ?: state.mediaId
        } ?: return
        viewModelScope.launch {
            val tagKind = when (kind) {
                PlayKind.Track -> TagKind.Track
                PlayKind.Episode -> TagKind.Episode
                PlayKind.Book -> if (isSermon(id)) TagKind.Sermon else TagKind.Book
            }
            val cover = if (kind == PlayKind.Track) state.albumId else state.coverId
            open(NfcTarget(tagKind, id, state.title, state.subtitle, cover ?: state.coverId, state.coverHash))
        }
    }

    fun close() {
        othersJob?.cancel()
        _state.value = null
    }

    /** After a failure: take the next tag. */
    fun tryAgain() = _state.update { s -> if (s != null && s.phase == NfcPhase.Failed) s.copy(phase = NfcPhase.Waiting, result = null) else s }

    fun setRepeat(choice: RepeatChoice) = edit { it.copy(repeat = choice) }

    fun setShuffle(on: Boolean) = edit { it.copy(shuffle = on) }

    private fun edit(block: (NfcSheetState) -> NfcSheetState) = _state.update { s ->
        // Options can change while the sheet waits (or after a failure), not while a tag is being written.
        if (s == null || !s.editable) s else block(s).copy(phase = NfcPhase.Waiting, result = null)
    }

    /** A tag came into range (reader mode's callback; any thread). */
    fun onTag(tag: Tag) = writeWith { message ->
        writer(tag, message).also { if (it == WriteResult.Written) afterWritten(tag) }
    }

    /** Writes the sheet's link through [run], off the main thread. Ignores a tag unless the sheet is waiting for one. */
    internal fun writeWith(run: (NdefMessage) -> WriteResult) {
        val s = _state.value ?: return
        if (!s.listening) return
        if (!_state.compareAndSet(s, s.copy(phase = NfcPhase.Writing, result = null))) return
        val message = NdefTagWriter.message(s.link, packageName)
        viewModelScope.launch(io) {
            val result = try {
                run(message)
            } catch (e: Exception) {
                WriteResult.Failed
            }
            _state.update { now ->
                if (now == null || now.session != s.session) now
                else now.copy(phase = if (result == WriteResult.Written) NfcPhase.Done else NfcPhase.Failed, result = result)
            }
            // Only a tag that was written turns sharing on (and only if the switch is on and the server does not have it yet).
            val after = _state.value
            if (result == WriteResult.Written && after != null && after.session == s.session && after.canShareWithOthers &&
                after.othersCanUse && after.othersServer != true
            ) syncOthers(s.session, s.target.id)
        }
    }

    private companion object {
        const val IGNORE_MS = 1_000
    }
}
