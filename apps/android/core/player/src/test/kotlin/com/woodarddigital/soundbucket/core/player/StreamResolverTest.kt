package com.woodarddigital.soundbucket.core.player

import com.woodarddigital.soundbucket.core.model.ItemStreamFile
import com.woodarddigital.soundbucket.core.model.ItemStreamResponse
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class StreamResolverTest {
    private val api = FakePlaybackApi()
    private var clock = 1_000_000L
    private val base = "https://sb.example/prefix".toHttpUrl()
    private val resolver = StreamResolver(api, { base }, now = { clock })

    @Test fun trackUrlsAreCachedUntilTheMarginBeforeExpiry() = runTest {
        api.expiresAt = { clock + 6 * 3_600_000 }
        val first = resolver.resolve(MediaRef.Track("t1"))
        resolver.resolve(MediaRef.Track("t1"))
        assertEquals(1, api.trackRequests.size)

        // 4 minutes from expiry is inside the 5-minute margin: ask again, and the new URL is used
        clock += 6 * 3_600_000 - 4 * 60_000
        api.urlFor = { "https://bucket.example/t/$it?sig=2" }
        val second = resolver.resolve(MediaRef.Track("t1"))
        assertEquals(2, api.trackRequests.size)
        assertTrue(first.url.endsWith("sig=1"))
        assertTrue(second.url.endsWith("sig=2"))
    }

    @Test fun theEpisodeFileIdIsObservableOnceTheStreamResolves() = runTest {
        api.episodeStreamAnswer = { com.woodarddigital.soundbucket.core.model.EpisodeStreamResponse(clock + 6 * 3_600_000, "presigned", "https://b/e", fileId = "f9") }
        val seen = mutableListOf<String?>()
        val job = launch(kotlinx.coroutines.test.UnconfinedTestDispatcher(testScheduler)) { resolver.observeEpisodeFileId("e1").toList(seen) }
        resolver.resolve(MediaRef.Episode("e1"))
        job.cancel()
        assertEquals(listOf<String?>(null, "f9"), seen)
    }

    @Test fun justOutsideTheMarginStillUsesTheCache() = runTest {
        api.expiresAt = { clock + 10 * 60_000 }
        resolver.resolve(MediaRef.Track("t1"))
        clock += 4 * 60_000 // 6 minutes left
        resolver.resolve(MediaRef.Track("t1"))
        assertEquals(1, api.trackRequests.size)
    }

    @Test fun oneBatchCoversTheCurrentAndNextTracks() = runTest {
        resolver.upcomingTrackIds = { listOf("t2", "t3", "t4") }
        resolver.resolve(MediaRef.Track("t1"))
        assertEquals(listOf(listOf("t1", "t2", "t3")), api.trackRequests)
        // t2 and t3 were fetched with it
        resolver.resolve(MediaRef.Track("t2"))
        resolver.resolve(MediaRef.Track("t3"))
        assertEquals(1, api.trackRequests.size)
    }

    @Test fun neverMoreThanTenInABatch() = runTest {
        val big = StreamResolver(api, { base }, now = { clock }, lookahead = 50)
        big.upcomingTrackIds = { (2..30).map { "t$it" } }
        big.resolve(MediaRef.Track("t1"))
        assertEquals(10, api.trackRequests.single().size)
    }

    @Test fun downloadedTracksAreLeftOutOfTheBatch() = runTest {
        val r = StreamResolver(api, { base }, now = { clock }, isLocal = { it == MediaRef.Track("t2") })
        r.upcomingTrackIds = { listOf("t2", "t3") }
        r.resolve(MediaRef.Track("t1"))
        assertEquals(listOf("t1", "t3"), api.trackRequests.single())
    }

    @Test fun unavailableTracksThrowAndAreNotAskedAgain() = runTest {
        api.unavailable = setOf("t2")
        var told = emptyList<String>()
        resolver.onUnavailable = { told = it }
        resolver.upcomingTrackIds = { listOf("t2") }
        resolver.resolve(MediaRef.Track("t1"))
        assertEquals(listOf("t2"), told)
        assertTrue(resolver.isUnavailable("t2"))
        assertThrows(TrackUnavailableException::class.java) { kotlinx.coroutines.runBlocking { resolver.resolve(MediaRef.Track("t2")) } }
        assertEquals(1, api.trackRequests.size)
    }

    @Test fun invalidateForcesANewLookup() = runTest {
        resolver.resolve(MediaRef.Track("t1"))
        resolver.invalidate(MediaRef.Track("t1"))
        resolver.resolve(MediaRef.Track("t1"))
        assertEquals(2, api.trackRequests.size)
    }

    @Test fun relativeUrlsBecomeAbsoluteOnTheServerWithItsPrefix() = runTest {
        api.urlFor = { "/api/media/tracks/$it" }
        assertEquals("https://sb.example/prefix/api/media/tracks/t1", resolver.resolve(MediaRef.Track("t1")).url)
        assertEquals("https://x/y", StreamResolver.absolute("https://x/y", base))
    }

    @Test fun bookFilesComeFromOneItemStream() = runTest {
        api.itemStreamAnswer = {
            ItemStreamResponse(clock + 6 * 3_600_000, listOf(ItemStreamFile("f1", 0, "https://b/1"), ItemStreamFile("f2", 1, "/api/media/items/b1/files/f2", 600_000)))
        }
        assertEquals("https://b/1", resolver.resolve(MediaRef.BookFile("b1", "f1")).url)
        assertEquals("https://sb.example/prefix/api/media/items/b1/files/f2", resolver.resolve(MediaRef.BookFile("b1", "f2")).url)
        assertEquals(1, api.itemStreamRequests.size)
        assertThrows(StreamNotFoundException::class.java) { kotlinx.coroutines.runBlocking { resolver.resolve(MediaRef.BookFile("b1", "zz")) } }
    }

    @Test fun anExpiredBookStreamIsFetchedAgain() = runTest {
        api.itemStreamAnswer = { ItemStreamResponse(clock + 60_000, listOf(ItemStreamFile("f1", 0, "https://b/1"))) }
        resolver.resolve(MediaRef.BookFile("b1", "f1"))
        resolver.resolve(MediaRef.BookFile("b1", "f1")) // 1 minute left: inside the margin
        assertEquals(2, api.itemStreamRequests.size)
    }

    @Test fun episodeFallsBackToTheProxyAfterAFailure() = runTest {
        val first = resolver.resolve(MediaRef.Episode("e1"))
        assertEquals("https://bucket.example/e/e1", first.url)
        assertTrue(resolver.canFallBack(MediaRef.Episode("e1")))
        resolver.invalidate(MediaRef.Episode("e1"), useFallback = true)
        assertFalse(resolver.canFallBack(MediaRef.Episode("e1")))
        assertEquals("https://sb.example/prefix/api/episodes/e1/fetch", resolver.resolve(MediaRef.Episode("e1")).url)
        assertEquals(2, api.episodeStreamRequests.size)
    }
}
