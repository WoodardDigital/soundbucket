package com.woodarddigital.soundbucket.home

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.woodarddigital.soundbucket.core.data.BooksRepository
import com.woodarddigital.soundbucket.core.data.HomeLayoutRepository
import com.woodarddigital.soundbucket.core.data.MeRepository
import com.woodarddigital.soundbucket.core.data.SearchSection
import com.woodarddigital.soundbucket.core.data.SearchRepository
import com.woodarddigital.soundbucket.core.model.HOME_MAX_PINS
import com.woodarddigital.soundbucket.core.model.HomeKinds
import com.woodarddigital.soundbucket.core.model.HomeLayout
import com.woodarddigital.soundbucket.core.model.HomeView
import com.woodarddigital.soundbucket.core.model.Pin
import com.woodarddigital.soundbucket.core.network.managementMessage
import dagger.hilt.android.lifecycle.HiltViewModel
import javax.inject.Inject
import kotlin.random.Random
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** One thing the pin picker offers. [sub] says what kind it is ("Album · Chopin"). */
data class PickerEntry(val pin: Pin, val label: String, val sub: String)

sealed interface CustomizePhase {
    data object Loading : CustomizePhase
    data object Ready : CustomizePhase
    data class Failed(val message: String) : CustomizePhase
}

data class CustomizeUiState(
    val phase: CustomizePhase = CustomizePhase.Loading,
    val draft: HomeLayout = HomeLayout.default(),
    val dirty: Boolean = false,
    val saving: Boolean = false,
    /** A pinned row's id: its pins are shown. */
    val editingRowId: String? = null,
    val picking: Boolean = false,
    val query: String = "",
    val found: List<PickerEntry> = emptyList(),
    /** Fixed screens and libraries that match [query]; they need no request. */
    val local: List<PickerEntry> = emptyList(),
    /** What pins are called, by pin key: from the cards Home shows and from the picker. */
    val names: Map<String, String> = emptyMap(),
    /** A save, reset or search that the server refused or could not reach. */
    val error: String? = null,
    val confirmReset: Boolean = false,
    val addingRow: Boolean = false,
) {
    val editingRow get() = draft.rows.firstOrNull { it.id == editingRowId }

    /** The picker's list: fixed things first, then search hits, minus what the row already holds. */
    val entries: List<PickerEntry>
        get() {
            val have = editingRow?.pins.orEmpty().mapTo(mutableSetOf()) { it.key }
            return (local + found).filter { it.pin.key !in have }.distinctBy { it.pin.key }
        }

    fun label(pin: Pin): String = names[pin.key] ?: pin.fallbackLabel()
}

/** What the screen does after a save or reset went through: say [text] and go back. */
data class CustomizeDone(val text: String)

/**
 * The Customize editor: a draft of the layout that is saved with one PUT. Rows and pins are edited in the draft only;
 * nothing reaches the server until Save (or Reset, which deletes the layout).
 */
@HiltViewModel
class CustomizeViewModel internal constructor(
    private val layouts: HomeLayoutRepository,
    private val search: SearchRepository,
    private val me: MeRepository,
    private val books: BooksRepository,
    private val random: Random,
    private val debounceMs: Long,
) : ViewModel() {
    @Inject constructor(layouts: HomeLayoutRepository, search: SearchRepository, me: MeRepository, books: BooksRepository) :
        this(layouts, search, me, books, Random.Default, SEARCH_DEBOUNCE_MS)

    private val ui = MutableStateFlow(CustomizeUiState())
    val state: StateFlow<CustomizeUiState> = ui.asStateFlow()

    private val doneEvents = Channel<CustomizeDone>(Channel.BUFFERED)

    /** Sent once after a save or reset went through. */
    val done: Flow<CustomizeDone> = doneEvents.receiveAsFlow()

    private var searchJob: Job? = null
    private var searchSeq = 0

    init {
        load()
    }

    fun load() {
        ui.update { it.copy(phase = CustomizePhase.Loading, error = null) }
        viewModelScope.launch {
            val names = knownNames()
            try {
                val answer = layouts.load(force = true)
                ui.update { it.copy(phase = CustomizePhase.Ready, draft = answer.layout, dirty = false, names = names) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                ui.update { it.copy(phase = CustomizePhase.Failed(e.managementMessage())) }
            }
        }
    }

    /** Titles of what the pinned rows show now, so the pin lists name things instead of saying "Book". */
    private suspend fun knownNames(): Map<String, String> {
        val rows = runCatching { books.observeHome().first()?.rows }.getOrNull().orEmpty()
        return rows.filter { it.kind == HomeKinds.PINNED }
            .flatMap { it.items }
            .mapNotNull { c -> c.pinKey?.let { it to c.title } }
            .toMap()
    }

    private fun edit(f: (HomeLayout) -> HomeLayout) = ui.update { it.copy(draft = f(it.draft), dirty = true, error = null) }

    fun moveRowUp(id: String) = edit { it.shiftRow(id, -1) }
    fun moveRowDown(id: String) = edit { it.shiftRow(id, 1) }
    fun toggleHidden(id: String) = edit { it.toggleHidden(id) }
    fun stepLimit(id: String, by: Int) = edit { it.stepLimit(id, by) }
    fun setLimit(id: String, limit: Int) = edit { it.setLimit(id, limit) }
    fun rename(id: String, title: String) = edit { it.renameRow(id, title) }
    fun deleteRow(id: String) {
        edit { it.removeRow(id) }
        if (ui.value.editingRowId == id) ui.update { it.copy(editingRowId = null, picking = false) }
    }

    fun openAddRow() = ui.update { it.copy(addingRow = true) }
    fun closeAddRow() = ui.update { it.copy(addingRow = false) }

    /** Adds a row of [kind] (a pinned row starts empty). A full layout (20 rows) is left alone. */
    fun addRow(kind: String) {
        ui.update { it.copy(addingRow = false) }
        edit { it.addRow(kind, random) }
    }

    fun movePinUp(rowId: String, index: Int) = edit { it.movePin(rowId, index, index - 1) }
    fun movePinDown(rowId: String, index: Int) = edit { it.movePin(rowId, index, index + 1) }
    fun removePin(rowId: String, pin: Pin) = edit { it.removePin(rowId, pin) }

    fun editPins(rowId: String) = ui.update { it.copy(editingRowId = rowId, picking = false) }

    fun openPicker() {
        ui.update { it.copy(picking = true, query = "", found = emptyList()) }
        refreshLocal()
    }

    /** Back one level: the picker, then a row's pins, then the list. Returns false when already at the list. */
    fun back(): Boolean {
        val s = ui.value
        return when {
            s.picking -> { searchJob?.cancel(); ui.update { it.copy(picking = false, query = "", found = emptyList()) }; true }
            s.editingRowId != null -> { ui.update { it.copy(editingRowId = null) }; true }
            else -> false
        }
    }

    fun addPin(entry: PickerEntry) {
        val row = ui.value.editingRowId ?: return
        ui.update { it.copy(names = it.names + (entry.pin.key to entry.label)) }
        edit { it.addPin(row, entry.pin) }
    }

    val pinsFull: Boolean get() = ui.value.editingRow?.pins.orEmpty().size >= HOME_MAX_PINS

    fun setQuery(text: String) {
        ui.update { it.copy(query = text) }
        refreshLocal()
        searchJob?.cancel()
        val term = text.trim()
        if (term.length < 2) {
            ui.update { it.copy(found = emptyList()) }
            return
        }
        val mine = ++searchSeq
        searchJob = viewModelScope.launch {
            delay(debounceMs)
            val hits = runCatching { search.search(term) }.getOrNull()
            if (mine == searchSeq && hits != null) ui.update { it.copy(found = pickerHits(hits)) }
        }
    }

    private fun refreshLocal() {
        viewModelScope.launch {
            val libraries = runCatching { me.current().libraries }.getOrDefault(emptyList())
            ui.update { it.copy(local = localEntries(it.query, libraries.map { l -> Triple(l.id, l.name, l.kind) })) }
        }
    }

    fun askReset() = ui.update { it.copy(confirmReset = true) }
    fun cancelReset() = ui.update { it.copy(confirmReset = false) }

    fun save() {
        val s = ui.value
        if (s.saving || s.phase != CustomizePhase.Ready) return
        ui.update { it.copy(saving = true, error = null) }
        viewModelScope.launch {
            try {
                layouts.save(s.draft)
                ui.update { it.copy(saving = false, dirty = false) }
                doneEvents.send(CustomizeDone("Home updated"))
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                ui.update { it.copy(saving = false, error = e.managementMessage()) }
            }
        }
    }

    fun reset() {
        ui.update { it.copy(confirmReset = false, saving = true, error = null) }
        viewModelScope.launch {
            try {
                layouts.reset()
                ui.update { it.copy(saving = false, dirty = false) }
                doneEvents.send(CustomizeDone("Home reset"))
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                ui.update { it.copy(saving = false, error = e.managementMessage()) }
            }
        }
    }

    companion object {
        const val SEARCH_DEBOUNCE_MS = 250L
    }
}

private fun String.has(needle: String) = needle.isEmpty() || contains(needle, ignoreCase = true)

/** Liked songs, the fixed screens and the member's libraries that match [query]. They need no request. */
fun localEntries(query: String, libraries: List<Triple<String, String, String>>): List<PickerEntry> {
    val term = query.trim()
    val fixed = buildList {
        add(PickerEntry(Pin.liked(), "Liked songs", "Playlist"))
        HomeView.entries.forEach { add(PickerEntry(Pin.view(it), it.title, "Screen")) }
    }.filter { it.label.has(term) }
    val libs = libraries.filter { it.second.has(term) }.map { (id, name, _) -> PickerEntry(Pin.library(id), name, "Library") }
    return fixed + libs
}

/** Books, podcasts, albums, artists, playlists and genres from one search, as picker entries. Liked songs is fixed, not a hit. */
fun pickerHits(r: com.woodarddigital.soundbucket.core.data.SearchResults): List<PickerEntry> = buildList {
    (r.books as? SearchSection.Found)?.value?.items.orEmpty().forEach {
        add(PickerEntry(Pin.book(it.id), it.title, "Book" + (it.authors.firstOrNull()?.let { a -> " · ${a.name}" } ?: "")))
    }
    (r.podcasts as? SearchSection.Found)?.value?.podcasts.orEmpty().forEach { add(PickerEntry(Pin.podcast(it.id), it.title, "Podcast")) }
    val music = (r.music as? SearchSection.Found)?.value
    music?.albums.orEmpty().forEach { add(PickerEntry(Pin.album(it.id), it.title, "Album · ${it.albumArtist.name}")) }
    music?.artists.orEmpty().forEach { add(PickerEntry(Pin.artist(it.id), it.name, "Artist")) }
    music?.playlists.orEmpty().filter { it.kind != "liked" }.forEach { add(PickerEntry(Pin.playlist(it.id), it.name, "Playlist")) }
    music?.genres.orEmpty().forEach { add(PickerEntry(Pin.genre(it.id), it.name, "Genre")) }
}
