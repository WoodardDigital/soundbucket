package com.woodarddigital.soundbucket.player

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import dagger.hilt.android.lifecycle.HiltViewModel
import com.woodarddigital.soundbucket.core.data.BooksRepository
import com.woodarddigital.soundbucket.core.data.OutboxWriter
import com.woodarddigital.soundbucket.core.model.Bookmark
import com.woodarddigital.soundbucket.core.player.PlayerClient
import com.woodarddigital.soundbucket.core.player.PlayerSettings
import javax.inject.Inject
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch

/** The player's reach into the rest of the app: the client, the bookmarks of the loaded book and the skip intervals. */
@HiltViewModel
class PlayerViewModel @Inject constructor(
    val client: PlayerClient,
    private val books: BooksRepository,
    private val outbox: OutboxWriter,
    settings: PlayerSettings,
) : ViewModel() {

    /** Back and forward skip lengths in ms. */
    val skip: StateFlow<Pair<Long, Long>> = combine(settings.skipBackMs, settings.skipForwardMs) { b, f -> b to f }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), PlayerSettings.DEFAULT_SKIP_BACK_MS to PlayerSettings.DEFAULT_SKIP_FORWARD_MS)

    fun bookmarks(bookId: String): Flow<List<Bookmark>> =
        books.observeDetail(bookId).map { d -> d?.item?.bookmarks.orEmpty().sortedBy { it.positionMs } }

    fun addBookmark(note: String = "") = client.addBookmark(note)

    fun editBookmark(b: Bookmark, note: String) {
        viewModelScope.launch { outbox.enqueueBookmarkUpsert(b.itemId, b.positionMs, note, b.id, b.createdAt.takeIf { it > 0 }) }
    }

    fun deleteBookmark(b: Bookmark) {
        viewModelScope.launch { outbox.enqueueBookmarkDelete(b.id) }
    }

    /** Puts a deleted bookmark back with its own id and creation time. */
    fun undoDelete(b: Bookmark) {
        viewModelScope.launch { outbox.enqueueBookmarkUpsert(b.itemId, b.positionMs, b.note, b.id, b.createdAt.takeIf { it > 0 }) }
    }
}
