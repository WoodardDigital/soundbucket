package com.woodarddigital.soundbucket.shares

import com.woodarddigital.soundbucket.core.data.AdminSharesPage
import com.woodarddigital.soundbucket.core.data.MyShares
import com.woodarddigital.soundbucket.core.data.SharesRepository
import com.woodarddigital.soundbucket.core.model.AdminShareOut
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
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow

fun share(
    id: String = "s1", kind: String = "track", state: String = ShareStates.READY, start: Long = 0, end: Long = 30_000,
    failure: String? = null, url: String = "https://sb.example.com/s/tok-$id", title: String = "Song",
) = ShareOut(id, kind, "t1", title, "Band", start, end, 1, 2, state, failure, url, "/s/tok-$id")

class FakeShares : SharesRepository {
    var limits = ShareLimits(enabled = true)
    var list = mutableListOf<ShareOut>()
    var mineError: Exception? = null
    val created = mutableListOf<List<Any?>>()
    var createResult: () -> ShareOut = { share(state = ShareStates.READY) }
    var createError: Exception? = null
    val revoked = mutableListOf<String>()
    var revokeError: Exception? = null
    /** What `get` answers, one per call; the last one repeats. */
    var gets = mutableListOf<ShareOut>()
    var getCalls = 0
    var admin = AdminSharesPage(emptyList(), null)
    var adminPages = mutableListOf<AdminSharesPage>()
    val adminCursors = mutableListOf<String?>()

    override suspend fun mine(): MyShares {
        mineError?.let { throw it }
        return MyShares(limits, list.toList())
    }

    override suspend fun create(kind: String, id: String, startMs: Long?, endMs: Long?): ShareOut {
        created += listOf(kind, id, startMs, endMs)
        createError?.let { throw it }
        return createResult()
    }

    override suspend fun get(id: String): ShareOut {
        val i = getCalls++.coerceAtMost(gets.lastIndex)
        return gets[i]
    }

    override suspend fun revoke(id: String) {
        revokeError?.let { throw it }
        revoked += id
    }

    override suspend fun adminList(userId: String?, cursor: String?, limit: Int): AdminSharesPage {
        adminCursors += cursor
        return if (adminPages.isNotEmpty()) adminPages.removeAt(0) else admin
    }
}

class FakePreview : SnippetPreview {
    val flow = MutableStateFlow<PreviewState>(PreviewState.Idle)
    override val state: StateFlow<PreviewState> = flow
    val played = mutableListOf<PreviewRequest>()
    var stops = 0
    var length: Long? = null
    var lengthGate: kotlinx.coroutines.CompletableDeferred<Unit>? = null
    val lengthAsked = mutableListOf<PreviewRequest>()
    override suspend fun duration(request: PreviewRequest): Long? {
        lengthAsked += request
        lengthGate?.await()
        return length
    }
    override fun play(request: PreviewRequest) {
        played += request
        flow.value = PreviewState.Playing
    }
    override fun stop() {
        stops++
        flow.value = PreviewState.Idle
    }
}

class FakePlayer(var position: Long = 0) : PlayerClient by NoopPlayerClient {
    val s = MutableStateFlow(PlayerState())
    override val state: StateFlow<PlayerState> = s
    var pauses = 0
    var otherCalls = 0
    override fun positionMs() = position
    override fun pause() { pauses++ }
    override fun seekTo(positionMs: Long) { otherCalls++ }
    override fun play() { otherCalls++ }
    override fun toggle() { otherCalls++ }
    fun loadTrack(id: String, duration: Long) {
        s.value = PlayerState(connected = true, kind = PlayKind.Track, mediaId = id, trackId = id, title = "Song", subtitle = "Band", durationMs = duration, albumId = "al1", coverId = "al1")
    }
    fun loadBook(id: String, duration: Long) {
        s.value = PlayerState(connected = true, kind = PlayKind.Book, mediaId = id, bookId = id, title = "Book", subtitle = "Author", durationMs = duration, coverId = id)
    }
    fun loadEpisode(id: String, duration: Long) {
        s.value = PlayerState(connected = true, kind = PlayKind.Episode, mediaId = id, title = "Ep", subtitle = "Show", durationMs = duration, coverId = "p1")
    }
}

class FakeOnline(initial: Boolean = true) : NetworkMonitor {
    val flow = MutableStateFlow(initial)
    override val online: Flow<Boolean> = flow
}
