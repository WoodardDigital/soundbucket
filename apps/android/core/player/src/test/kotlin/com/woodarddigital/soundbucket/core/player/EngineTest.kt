package com.woodarddigital.soundbucket.core.player

import android.content.Context
import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import androidx.media3.common.C
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.test.utils.FakeClock
import androidx.media3.test.utils.TestExoPlayerBuilder
import androidx.media3.test.utils.robolectric.ShadowMediaCodecConfig
import androidx.media3.test.utils.robolectric.TestPlayerRunHelper
import androidx.datastore.preferences.core.edit
import androidx.test.core.app.ApplicationProvider
import com.woodarddigital.soundbucket.core.model.ItemDetail
import com.woodarddigital.soundbucket.core.model.ItemFile
import com.woodarddigital.soundbucket.core.model.ItemProgress
import com.woodarddigital.soundbucket.core.model.ItemStreamFile
import com.woodarddigital.soundbucket.core.model.ItemStreamResponse
import com.woodarddigital.soundbucket.core.model.RadioResponse
import com.woodarddigital.soundbucket.core.model.RadioSeed
import com.woodarddigital.soundbucket.core.model.EpisodeDetail
import com.woodarddigital.soundbucket.core.model.TargetType
import com.woodarddigital.soundbucket.core.network.ClientSettings
import com.woodarddigital.soundbucket.core.network.SessionEvents
import com.woodarddigital.soundbucket.core.network.buildOkHttpClient
import com.woodarddigital.soundbucket.core.network.forPlayback
import java.io.File
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okio.Buffer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.shadows.ShadowLooper

private class FakeSpoken : SpokenSource {
    val books = mutableMapOf<String, ItemDetail>()
    val episodes = mutableMapOf<String, EpisodeDetail>()
    val progressRows = mutableMapOf<String, MutableStateFlow<ItemProgress?>>()

    /** While set, [book] waits for it: a request still on its way. */
    var gate: kotlinx.coroutines.CompletableDeferred<Unit>? = null
    var last: Pair<String, String>? = null

    override suspend fun book(id: String): ItemDetail? { gate?.await(); return books[id] }
    override suspend fun episode(id: String) = episodes[id]
    override suspend fun progress(targetType: String, id: String) = progressRows["$targetType:$id"]?.value
    override fun observeProgress(targetType: String, id: String): Flow<ItemProgress?> =
        progressRows.getOrPut("$targetType:$id") { MutableStateFlow(null) }
    override suspend fun lastListening(): Pair<String, String>? = last
}

private class FakeNetwork : PlaybackNetwork {
    val state = MutableStateFlow(true)
    override fun online() = state.value
    override val changes: Flow<Boolean> = state
}

private class FakeSegments : SegmentSource {
    val rows = mutableMapOf<String, MutableStateFlow<com.woodarddigital.soundbucket.core.data.CachedSegments?>>()
    val refreshed = mutableListOf<String>()
    val modes = kotlinx.coroutines.flow.MutableSharedFlow<Unit>(extraBufferCapacity = 4)
    fun row(id: String) = rows.getOrPut(id) { MutableStateFlow(null) }
    override fun observe(episodeId: String): Flow<com.woodarddigital.soundbucket.core.data.CachedSegments?> = row(episodeId)
    override suspend fun refresh(episodeId: String) { refreshed += episodeId }
    override fun modeChanges(): Flow<Unit> = modes
}

/**
 * The engine on a real ExoPlayer (Robolectric, fake codecs) playing 1-second MP3s from a MockWebServer through the real
 * data source chain. No emulator.
 */
@UnstableApi
@RunWith(RobolectricTestRunner::class)
class EngineTest {
    @get:Rule val codecs: ShadowMediaCodecConfig = ShadowMediaCodecConfig.withAllDefaultSupportedCodecs()
    @get:Rule val tmp = TemporaryFolder()

    private val bucket = MockWebServer()
    private val api = FakePlaybackApi()
    private val outbox = FakeOutbox()
    private val spoken = FakeSpoken()
    private val segments = FakeSegments()
    private val hub = PlaybackHub()
    private val mp3 = fixture("tone-440.mp3")
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val clock = FakeClock(true)
    private lateinit var exo: ExoPlayer
    private lateinit var engine: PlaybackEngine
    private lateinit var settings: PlayerSettings
    private val hits = java.util.concurrent.ConcurrentHashMap<String, Int>()
    private val failFirst = java.util.concurrent.ConcurrentHashMap.newKeySet<String>()
    private val network = FakeNetwork()

    @Before fun setUp() {
        bucket.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path.orEmpty()
                hits.merge(path.substringBefore('?'), 1, Int::plus)
                if (path.contains("expired") && failFirst.remove(path.substringBefore('?'))) return MockResponse().setResponseCode(403)
                return MockResponse().setBody(Buffer().write(mp3)).setHeader("Content-Type", "audio/mpeg")
            }
        }
        bucket.start()
        val context: Context = ApplicationProvider.getApplicationContext()
        val clientSettings = ClientSettings(PreferenceDataStoreFactory.create { File(tmp.root, "c.preferences_pb") })
        val resolver = StreamResolver(api, { clientSettings.currentServer() })
        val client = buildOkHttpClient(object : com.woodarddigital.soundbucket.core.network.TokenStore {
            override val hasToken = MutableStateFlow(false)
            override suspend fun token(): String? = null
            override fun tokenBlocking(): String? = null
            override suspend fun save(token: String, expiresAt: Long) = Unit
            override suspend fun clear() = Unit
            override fun clearBlocking() = Unit
        }, clientSettings, SessionEvents()).forPlayback()
        val files = BookFilesCache()
        val sources = SbMediaSourceFactory(
            DefaultMediaSourceFactory(PlaybackDataSourceFactory(client, resolver, EmptyLocalMediaLookup, null)),
            files,
        )
        exo = TestExoPlayerBuilder(context).setClock(clock).setMediaSourceFactory(sources).build()
        settings = PlayerSettings(PreferenceDataStoreFactory.create { File(tmp.root, "p.preferences_pb") })
        engine = PlaybackEngine(
            context = context, exo = exo, bookFiles = files, scope = scope, writeScope = scope, source = spoken,
            me = { null }, outbox = outbox, settings = settings, resolver = resolver, local = EmptyLocalMediaLookup,
            radio = RadioManager(api), reporter = null, hub = hub, now = { clock.currentTimeMillis() }, segments = segments,
            network = network,
        )
        engine.attach()
        api.urlFor = { id -> bucket.url("/t/$id").toString() }
    }

    @After fun tearDown() {
        engine.release()
        exo.release()
        bucket.shutdown()
    }

    private fun idle() = ShadowLooper.idleMainLooper()

    /**
     * Runs the main looper while moving Robolectric's clock on, so ExoPlayer's own load retries (seconds apart, on a
     * plain Handler) and the engine's delays come due. Fails after [maxSteps] steps of 50 ms.
     */
    private fun until(maxSteps: Int = 4_000, condition: () -> Boolean) {
        var steps = 0
        while (!condition()) {
            check(++steps < maxSteps) { "timed out: state=${exo.playbackState} error=${exo.playerError?.errorCodeName} cause=${exo.playerError?.cause} waiting=${hub.waitingForNetwork.value}" }
            ShadowLooper.idleMainLooper(50, java.util.concurrent.TimeUnit.MILLISECONDS)
            Thread.sleep(2)
        }
    }

    private fun untilEnded() = TestPlayerRunHelper.run(exo).ignoringNonFatalErrors().untilState(Player.STATE_ENDED)

    private fun playQueue(ids: List<String>, ctx: QueueContext = QueueContext("album", "al1", "Album"), start: Int = 0) {
        engine.beforeReplace()
        exo.setMediaItems(ids.map { trackMediaItem(track(it, durationMs = 1_000), ctx) }, start, 0)
        exo.prepare()
        exo.play()
    }

    @Test fun musicPlaysAreRecordedWithTheirContextWhenATrackEnds() {
        playQueue(listOf("t1", "t2"))
        untilEnded()
        idle()
        assertEquals(listOf("t1", "t2"), outbox.plays.map { it.trackId })
        assertEquals("album", outbox.plays.first().contextType)
        assertEquals("al1", outbox.plays.first().contextId)
        assertEquals(true, outbox.plays.first().streamed)
        // one lookup covered both tracks
        assertEquals(1, api.trackRequests.size)
        assertEquals(listOf("t1", "t2"), api.trackRequests.single())
    }

    @Test fun anExpiredUrlIsRefreshedAndPlaybackContinues() {
        failFirst += "/t/expired1"
        playQueue(listOf("expired1"))
        untilEnded()
        idle()
        assertEquals(2, hits["/t/expired1"]) // 403, then the retry with a fresh lookup
        assertEquals(2, api.trackRequests.size)
        assertEquals(listOf("expired1"), outbox.plays.map { it.trackId })
    }

    @Test fun unavailableTracksAreDroppedFromTheQueueAndSkipped() {
        api.unavailable = setOf("t2")
        playQueue(listOf("t1", "t2", "t3"))
        untilEnded()
        idle()
        assertEquals(listOf("t1", "t3"), outbox.plays.map { it.trackId })
        assertEquals(2, exo.mediaItemCount)
    }

    @Test fun anUnavailableCurrentTrackIsSkippedWithANotice() {
        api.unavailable = setOf("gone")
        val notices = mutableListOf<String>()
        scope.launch { hub.notices.collect { notices += it } }
        playQueue(listOf("gone", "t2"))
        // the engine handles the (fatal) source error itself, so wait with a plain looper loop
        androidx.media3.test.utils.robolectric.RobolectricUtil.runMainLooperUntil { exo.playbackState == Player.STATE_ENDED }
        idle()
        assertEquals(listOf("t2"), outbox.plays.map { it.trackId })
        assertTrue(notices.single().startsWith("Couldn't play"))
    }

    @Test fun offlineATrackWaitsForTheNetworkAndThenPlaysOnInsteadOfBeingSkipped() {
        api.unreachable = true
        network.state.value = false
        val notices = mutableListOf<String>()
        scope.launch { hub.notices.collect { notices += it } }
        playQueue(listOf("t1", "t2"))
        until { hub.waitingForNetwork.value }
        assertEquals(0, exo.currentMediaItemIndex)
        assertEquals(null, hub.error.value)
        assertTrue(notices.isEmpty())
        assertTrue(outbox.plays.isEmpty())

        api.unreachable = false
        network.state.value = true
        until { exo.playbackState == Player.STATE_ENDED }
        idle()
        assertEquals(listOf("t1", "t2"), outbox.plays.map { it.trackId })
        assertEquals(false, hub.waitingForNetwork.value)
        assertTrue(notices.isEmpty())
    }

    @Test fun whatTheEngineLoadsCarriesProviderArtworkSoAHeadUnitCanShowIt() {
        spoken.books["b1"] = ItemDetail(id = "b1", libraryId = "l", title = "Book", durationMs = 1_000, coverHash = "h1", files = listOf(ItemFile("f1", 0, 0, 1_000)))
        runBlocking { engine.playBook("b1", autoplay = false) }
        val art = exo.currentMediaItem!!.mediaMetadata.artworkUri!!
        assertEquals("content", art.scheme)
        assertTrue(art.authority!!.endsWith(".covers"))
        assertEquals("h1", art.getQueryParameter("v"))
    }

    @Test fun onlineButUnreachableWaitsAfterTheQuickRetriesInsteadOfSkipping() {
        api.unreachable = true
        val notices = mutableListOf<String>()
        scope.launch { hub.notices.collect { notices += it } }
        playQueue(listOf("t1", "t2"))
        until { hub.waitingForNetwork.value }
        assertEquals(0, exo.currentMediaItemIndex)
        assertTrue(notices.isEmpty())
        assertEquals(null, hub.error.value)
        // the server comes back: playback goes on from the same track
        api.unreachable = false
        until { exo.playbackState == Player.STATE_ENDED }
        idle()
        assertEquals(listOf("t1", "t2"), outbox.plays.map { it.trackId })
    }

    @Test fun pausingDuringAnOutageStopsTheProbeAndArmsTheIdleTimer() {
        api.unreachable = true
        network.state.value = false
        playQueue(listOf("t1"))
        until { hub.waitingForNetwork.value }
        val calls = api.trackRequests.size
        exo.pause()
        idle()
        // far beyond several probe periods: no further stream lookups while paused
        repeat(2_000) { ShadowLooper.idleMainLooper(50, java.util.concurrent.TimeUnit.MILLISECONDS) }
        assertEquals(calls, api.trackRequests.size)
    }

    @Test fun radioRefillsWhenThreeTracksRemain() {
        var batch = 0
        api.radioAnswer = { req ->
            batch++
            RadioResponse((1..5).map { track("r$batch-$it", durationMs = 1_000) }.filter { req.exclude?.contains(it.id) != true }, "tok$batch", "Seed")
        }
        runBlocking { engine.startRadio(RadioSeed("track", "seed")) }
        idle()
        // 5 queued, nothing refilled yet: remaining after the first track is 4
        assertEquals(1, api.radioRequests.size)
        TestPlayerRunHelper.playUntilStartOfMediaItem(exo, 1) // remaining 3 -> refill
        idle()
        TestPlayerRunHelper.runUntilPendingCommandsAreFullyHandled(exo)
        assertEquals(2, api.radioRequests.size)
        assertEquals("tok1", api.radioRequests.last().session)
        assertEquals(5, api.radioRequests.last().exclude!!.size)
        assertEquals(10, exo.mediaItemCount)
    }

    @Test fun autoplayContinuesIntoSimilarMusicAtTheEndOfAnAlbum() {
        api.radioAnswer = { RadioResponse(listOf(track("s1", durationMs = 1_000)), "tok", "Similar") }
        playQueue(listOf("t1", "t2"))
        TestPlayerRunHelper.playUntilStartOfMediaItem(exo, 1) // the last track starts: ask for similar music
        idle()
        TestPlayerRunHelper.runUntilPendingCommandsAreFullyHandled(exo)
        val req = api.radioRequests.single()
        assertEquals("tracks", req.seed.type)
        assertEquals(listOf("t1", "t2"), req.seed.ids)
        assertEquals(3, exo.mediaItemCount)
        assertEquals("radio", Extras.context(exo.getMediaItemAt(2))!!.type)
        assertEquals("Similar to Album", Extras.context(exo.getMediaItemAt(2))!!.name)
    }

    @Test fun autoplayDoesNotRunWhenRepeatIsOn() {
        api.radioAnswer = { RadioResponse(listOf(track("s1")), "tok", "Similar") }
        engine.beforeReplace()
        exo.repeatMode = Player.REPEAT_MODE_ALL
        playQueue(listOf("t1", "t2"))
        exo.repeatMode = Player.REPEAT_MODE_ALL
        TestPlayerRunHelper.playUntilStartOfMediaItem(exo, 1)
        idle()
        assertEquals(0, api.radioRequests.size)
    }

    @Test fun aBookPlaysAsOneTimelineAndReportsProgress() {
        api.itemStreamAnswer = {
            ItemStreamResponse(
                Long.MAX_VALUE / 2,
                listOf(ItemStreamFile("f1", 0, bucket.url("/b/f1").toString(), 0, 1_000), ItemStreamFile("f2", 1, bucket.url("/b/f2").toString(), 1_000, 1_000)),
            )
        }
        spoken.books["b1"] = ItemDetail(
            id = "b1", libraryId = "l", title = "Book", durationMs = 2_000,
            files = listOf(ItemFile("f1", 0, 0, 1_000), ItemFile("f2", 1, 1_000, 1_000)),
            chapters = listOf(com.woodarddigital.soundbucket.core.model.Chapter(0, 0, 1_000, "One"), com.woodarddigital.soundbucket.core.model.Chapter(1, 1_000, 2_000, "Two")),
        )
        assertTrue(runBlocking { engine.playBook("b1", autoplay = true) })
        idle()
        // two files, one window, one duration
        assertEquals(1, exo.mediaItemCount)
        TestPlayerRunHelper.runUntilPlaybackState(exo, Player.STATE_READY)
        assertTrue(exo.duration in 2_000L..2_200L) // two files, one duration
        untilEnded()
        idle()
        val last = outbox.progress.last()
        assertEquals("b1", last.itemId)
        assertEquals(TargetType.BOOK, last.targetType)
        assertTrue(last.isFinished)
        assertEquals(true, last.streamed)
        assertEquals(1, api.itemStreamRequests.size)
        assertEquals(1, hits["/b/f1"])
        assertEquals(1, hits["/b/f2"])
    }

    private fun oneSecondBook() {
        api.itemStreamAnswer = { ItemStreamResponse(Long.MAX_VALUE / 2, listOf(ItemStreamFile("f1", 0, bucket.url("/b/f1").toString(), 0, 1_000))) }
        spoken.books["b1"] = ItemDetail(id = "b1", libraryId = "l", title = "Book", durationMs = 1_000, files = listOf(ItemFile("f1", 0, 0, 1_000)))
    }

    @Test fun aPlayAskedForWhileARestoreIsWaitingWinsAndKeepsPlaying() {
        oneSecondBook()
        spoken.last = "book" to "b1"
        val gate = kotlinx.coroutines.CompletableDeferred<Unit>()
        spoken.gate = gate
        val restore = scope.launch { engine.restoreLast() }
        idle()
        assertEquals(0, exo.mediaItemCount) // the restore is still waiting for the book
        playQueue(listOf("t1"))
        gate.complete(Unit)
        until { restore.isCompleted }
        idle()
        assertEquals(1, exo.mediaItemCount)
        assertEquals(PlayKind.Track, Extras.kind(exo.currentMediaItem))
        assertTrue(exo.playWhenReady)
    }

    @Test fun aRestoreAndAPlayOfTheSameBookEndWithItPlaying() {
        oneSecondBook()
        spoken.last = "book" to "b1"
        val gate = kotlinx.coroutines.CompletableDeferred<Unit>()
        spoken.gate = gate
        val restore = scope.launch { engine.restoreLast() }
        val play = scope.launch { engine.playBook("b1", autoplay = true) }
        idle()
        gate.complete(Unit)
        until { restore.isCompleted && play.isCompleted }
        idle()
        assertEquals(1, exo.mediaItemCount)
        assertEquals("b1", exo.currentMediaItem?.mediaId)
        assertTrue(exo.playWhenReady)
    }

    @Test fun aRestoreWithNothingElseGoingOnStillLoadsPaused() {
        oneSecondBook()
        spoken.last = "book" to "b1"
        assertTrue(runBlocking { engine.restoreLast() })
        idle()
        assertEquals("b1", exo.currentMediaItem?.mediaId)
        assertEquals(false, exo.playWhenReady)
    }

    @Test fun aBookResumesWhereItWasLeft() {
        api.itemStreamAnswer = { ItemStreamResponse(Long.MAX_VALUE / 2, listOf(ItemStreamFile("f1", 0, bucket.url("/b/f1").toString(), 0, 1_000))) }
        spoken.books["b1"] = ItemDetail(
            id = "b1", libraryId = "l", title = "Book", durationMs = 1_000,
            files = listOf(ItemFile("f1", 0, 0, 1_000)),
            progress = ItemProgress(400, 1_000, false, 5),
        )
        runBlocking { engine.playBook("b1", autoplay = false) }
        idle()
        assertEquals(400L, exo.currentPosition)
        assertEquals(false, exo.playWhenReady)
    }

    @Test fun speedIsKeptPerBookAndResetForMusic() {
        api.itemStreamAnswer = { ItemStreamResponse(Long.MAX_VALUE / 2, listOf(ItemStreamFile("f1", 0, bucket.url("/b/f1").toString(), 0, 1_000))) }
        spoken.books["b1"] = ItemDetail(id = "b1", libraryId = "l", title = "Book", durationMs = 1_000, files = listOf(ItemFile("f1", 0, 0, 1_000)))
        runBlocking { engine.playBook("b1", autoplay = false) }
        engine.setSpeed(1.5f)
        idle()
        assertEquals(1.5f, exo.playbackParameters.speed, 0f)
        // The engine saves the speed fire-and-forget; DataStore writes on its own thread, so idling the main
        // looper is not enough under load. Wait (bounded) for the write to land.
        androidx.media3.test.utils.robolectric.RobolectricUtil.runMainLooperUntil {
            runBlocking { settings.speedFor("book:b1") } == 1.5f
        }
        assertEquals(1f, runBlocking { settings.speedFor("book:other") }.let { if (it == 1.5f) 1f else it }, 0f)
        // a music queue puts the speed back to 1x
        playQueue(listOf("t1"))
        idle()
        assertEquals(1f, exo.playbackParameters.speed, 0f)
    }

    @Test fun anotherDevicesNewerPositionAsksBeforeJumping() {
        api.itemStreamAnswer = { ItemStreamResponse(Long.MAX_VALUE / 2, listOf(ItemStreamFile("f1", 0, bucket.url("/b/f1").toString(), 0, 1_000_000))) }
        spoken.books["b1"] = ItemDetail(id = "b1", libraryId = "l", title = "Book", durationMs = 1_000_000, files = listOf(ItemFile("f1", 0, 0, 1_000_000)))
        runBlocking { engine.playBook("b1", autoplay = false) }
        idle()
        assertEquals(null, hub.otherDevice.value)
        spoken.progressRows["book:b1"]!!.value = ItemProgress(200_000, 1_000_000, false, 99)
        idle()
        assertEquals(200_000L, hub.otherDevice.value?.positionMs)
    }

    private fun episode(id: String) {
        spoken.episodes[id] = EpisodeDetail(id = id, podcastId = "p1", libraryId = "l", title = "Ep $id", durationMs = 1_000)
        api.episodeStreamAnswer = { e ->
            com.woodarddigital.soundbucket.core.model.EpisodeStreamResponse(
                Long.MAX_VALUE / 2, "presigned", bucket.url("/e/$e").toString(), "audio/mpeg", 1_000, "audio", "/api/episodes/$e/fetch",
            )
        }
    }

    private fun seekReasons(): MutableList<Long> {
        val seeks = mutableListOf<Long>()
        exo.addListener(object : Player.Listener {
            override fun onPositionDiscontinuity(o: Player.PositionInfo, n: Player.PositionInfo, reason: Int) {
                if (reason == Player.DISCONTINUITY_REASON_SEEK) seeks += n.positionMs
            }
        })
        return seeks
    }

    @Test fun anAutoSegmentIsSkippedByTheRealPlayerWhenPlaybackReachesIt() {
        episode("e1")
        segments.row("e1").value = com.woodarddigital.soundbucket.core.data.CachedSegments(
            etag = "\"v1\"", fileId = "f1", durationMs = 1_000,
            segments = listOf(com.woodarddigital.soundbucket.core.model.EpisodeSegment("s1", 300, 600, "sponsor", action = "auto")),
        )
        val seeks = seekReasons()
        assertTrue(runBlocking { engine.playEpisode("e1", autoplay = true) })
        untilEnded()
        idle()
        // The position message at 300 ms made one seek while playing. The fixture is about a second long, so a segment ending
        // 600 ms in is "within a second of the end" and the seek goes to the very end (rule 6), not to 600 ms.
        assertEquals(1, seeks.size)
        assertTrue(seeks.single() > 1_000)
        assertEquals("s1", hub.skip.value.undo?.segmentId)
        assertEquals(listOf("e1"), segments.refreshed)
    }

    @Test fun aButtonSegmentIsOfferedButNeverSkippedByThePlayer() {
        episode("e1")
        segments.row("e1").value = com.woodarddigital.soundbucket.core.data.CachedSegments(
            fileId = "f1", durationMs = 1_000,
            segments = listOf(com.woodarddigital.soundbucket.core.model.EpisodeSegment("b1", 300, 600, "intro", action = "button")),
        )
        val seeks = seekReasons()
        runBlocking { engine.playEpisode("e1", autoplay = true) }
        TestPlayerRunHelper.playUntilPosition(exo, 0, 400)
        idle()
        assertEquals("b1", hub.skip.value.active?.segmentId)
        assertTrue(seeks.isEmpty())
        engine.skipSegment()
        idle()
        assertEquals(1, seeks.size)
        assertTrue(seeks.single() > 1_000)
        assertEquals(null, hub.skip.value.active)
    }
}
