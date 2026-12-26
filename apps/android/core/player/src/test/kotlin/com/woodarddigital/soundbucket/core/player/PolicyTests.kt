package com.woodarddigital.soundbucket.core.player

import androidx.media3.common.PlaybackException
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.HttpDataSource
import com.woodarddigital.soundbucket.core.model.ItemProgress
import com.woodarddigital.soundbucket.core.model.RadioResponse
import com.woodarddigital.soundbucket.core.model.RadioSeed
import kotlinx.coroutines.test.runTest
import android.net.Uri
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class RecoveryPolicyTest {
    private fun http(code: Int) = PlaybackException(
        "x",
        HttpDataSource.InvalidResponseCodeException(code, "", null, emptyMap(), DataSpec(Uri.parse("https://x")), ByteArray(0)),
        PlaybackException.ERROR_CODE_IO_BAD_HTTP_STATUS,
    )

    @Test fun aYoutubeEpisodeWithNoCopyStopsWithoutRetrying() {
        fun err(state: String) = PlaybackException("x", YoutubeNotReadyException(state, null), PlaybackException.ERROR_CODE_IO_FILE_NOT_FOUND)
        assertEquals(Recovery.NotReady("Downloading…"), RecoveryPolicy.decide(err("downloading"), PlayKind.Episode, false, 0, true))
        assertEquals(Recovery.NotReady("Not downloaded yet"), RecoveryPolicy.decide(err("not_downloaded"), PlayKind.Episode, false, 0, true))
        assertEquals(Recovery.NotReady("Download failed"), RecoveryPolicy.decide(err("failed"), PlayKind.Episode, false, 2, true))
    }

    @Test fun anExpiredUrlIsRetriedWithBackoff() {
        assertEquals(Recovery.Retry(1_000), RecoveryPolicy.decide(http(403), PlayKind.Book, false, 0, false))
        assertEquals(Recovery.Retry(2_000), RecoveryPolicy.decide(http(403), PlayKind.Book, false, 1, false))
        assertEquals(Recovery.Retry(4_000), RecoveryPolicy.decide(http(403), PlayKind.Book, false, 2, false))
    }

    @Test fun afterThreeRetriesBooksFailAndMusicSkips() {
        assertEquals(Recovery.Fail(RecoveryPolicy.CHECK_CONNECTION, "stream"), RecoveryPolicy.decide(http(403), PlayKind.Book, false, 3, false))
        assertEquals(Recovery.Skip, RecoveryPolicy.decide(http(403), PlayKind.Track, false, 3, false))
    }

    @Test fun unavailableTracksAreSkippedAtOnce() {
        val e = PlaybackException("x", TrackUnavailableException("t1"), PlaybackException.ERROR_CODE_IO_UNSPECIFIED)
        assertEquals(Recovery.Skip, RecoveryPolicy.decide(e, PlayKind.Track, false, 0, false))
    }

    @Test fun aBrokenDownloadIsNeverRetried() {
        val r = RecoveryPolicy.decide(http(500), PlayKind.Book, true, 0, false)
        assertEquals(Recovery.Fail(RecoveryPolicy.BAD_DOWNLOAD, "download"), r)
    }

    @Test fun episodesTryTheProxyFirstOnce() {
        assertEquals(Recovery.Retry(0, fallback = true), RecoveryPolicy.decide(http(403), PlayKind.Episode, false, 0, true))
        assertEquals(Recovery.Retry(1_000), RecoveryPolicy.decide(http(403), PlayKind.Episode, false, 0, false))
    }

    @Test fun aMissingBookIsGone() {
        assertEquals(Recovery.Fail(RecoveryPolicy.GONE, "stream"), RecoveryPolicy.decide(http(404), PlayKind.Book, false, 0, false))
    }

    private fun netErr(code: Int = PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED) =
        PlaybackException("x", ResolveFailedException(java.net.UnknownHostException("server")), code)

    @Test fun offlineEveryKindWaitsForTheNetworkInsteadOfSkippingOrFailing() {
        for (kind in PlayKind.entries) {
            assertEquals(Recovery.WaitForNetwork(RecoveryPolicy.PROBE_MS), RecoveryPolicy.decide(netErr(), kind, false, 0, kind == PlayKind.Episode, online = false))
        }
        // the retries already spent do not matter: a track at its last retry still waits rather than being skipped
        assertEquals(Recovery.WaitForNetwork(RecoveryPolicy.PROBE_MS), RecoveryPolicy.decide(netErr(), PlayKind.Track, false, 3, false, online = false))
        // timeouts and unspecified IO errors are network errors too
        for (code in listOf(PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT, PlaybackException.ERROR_CODE_IO_UNSPECIFIED)) {
            assertEquals(Recovery.WaitForNetwork(RecoveryPolicy.PROBE_MS), RecoveryPolicy.decide(netErr(code), PlayKind.Book, false, 0, false, online = false))
        }
    }

    @Test fun theWaitIsBoundedThenBecomesAnErrorThatIsNotReported() {
        val left = 5_000L
        assertEquals(
            Recovery.WaitForNetwork(left),
            RecoveryPolicy.decide(netErr(), PlayKind.Book, false, 0, false, online = false, waitedMs = RecoveryPolicy.MAX_WAIT_MS - left),
        )
        val over = RecoveryPolicy.decide(netErr(), PlayKind.Track, false, 0, false, online = false, waitedMs = RecoveryPolicy.MAX_WAIT_MS)
        assertEquals(Recovery.Fail(RecoveryPolicy.NO_CONNECTION, "network"), over)
    }

    @Test fun onlineNetworkErrorsKeepTheQuickRetriesThenWaitInsteadOfSkipping() {
        assertEquals(Recovery.Retry(1_000), RecoveryPolicy.decide(netErr(), PlayKind.Track, false, 0, false, online = true))
        assertEquals(Recovery.Retry(4_000), RecoveryPolicy.decide(netErr(), PlayKind.Track, false, 2, false, online = true))
        // Android still says "validated" in a dead zone: after the retries, with no server answer, wait (every kind)
        for (kind in PlayKind.entries) {
            assertEquals(Recovery.WaitForNetwork(RecoveryPolicy.PROBE_MS), RecoveryPolicy.decide(netErr(), kind, false, 3, false, online = true))
        }
        // still bounded
        assertEquals(
            Recovery.Fail(RecoveryPolicy.NO_CONNECTION, "network"),
            RecoveryPolicy.decide(netErr(), PlayKind.Track, false, 3, false, online = true, waitedMs = RecoveryPolicy.MAX_WAIT_MS),
        )
    }

    @Test fun serverAnswersKeepTheOldRetryThenSkipRules() {
        assertEquals(Recovery.Skip, RecoveryPolicy.decide(http(500), PlayKind.Track, false, 3, false, online = true))
        assertEquals(Recovery.Fail(RecoveryPolicy.CHECK_CONNECTION, "stream"), RecoveryPolicy.decide(http(500), PlayKind.Book, false, 3, false, online = true))
        val parse = PlaybackException("x", null, PlaybackException.ERROR_CODE_PARSING_CONTAINER_MALFORMED)
        assertEquals(Recovery.Skip, RecoveryPolicy.decide(parse, PlayKind.Track, false, 3, false, online = true))
    }

    @Test fun anUnvalidatedNetworkGetsTheQuickRetriesBeforeWaiting() {
        assertEquals(Recovery.Retry(1_000), RecoveryPolicy.decide(netErr(), PlayKind.Track, false, 0, false, online = false, lanOnly = true))
        assertEquals(Recovery.WaitForNetwork(RecoveryPolicy.PROBE_MS), RecoveryPolicy.decide(netErr(), PlayKind.Track, false, 3, false, online = false, lanOnly = true))
        // without the flag an offline phone waits at once
        assertEquals(Recovery.WaitForNetwork(RecoveryPolicy.PROBE_MS), RecoveryPolicy.decide(netErr(), PlayKind.Track, false, 0, false, online = false, lanOnly = false))
    }

    @Test fun offlineDoesNotHideServerAnswersOrLocalFailures() {
        // an HTTP status means the server was reached
        assertEquals(Recovery.Retry(1_000), RecoveryPolicy.decide(http(403), PlayKind.Book, false, 0, false, online = false))
        // a downloaded file never needs the network, so its failure is the file's
        assertEquals(Recovery.Fail(RecoveryPolicy.BAD_DOWNLOAD, "download"), RecoveryPolicy.decide(netErr(), PlayKind.Track, true, 0, false, online = false))
        // the server said the track cannot be streamed
        val gone = PlaybackException("x", TrackUnavailableException("t1"), PlaybackException.ERROR_CODE_IO_UNSPECIFIED)
        assertEquals(Recovery.Skip, RecoveryPolicy.decide(gone, PlayKind.Track, false, 0, false, online = false))
        // a parsing error is not about the network
        val bad = PlaybackException("x", null, PlaybackException.ERROR_CODE_PARSING_CONTAINER_MALFORMED)
        assertEquals(Recovery.Retry(1_000), RecoveryPolicy.decide(bad, PlayKind.Book, false, 0, false, online = false))
    }
}

class ResumeTest {
    private fun p(pos: Long, at: Long, finished: Boolean = false) = ItemProgress(pos, 100_000, finished, at)

    @Test fun theNewerWriteWins() {
        assertEquals(50, resumePosition(p(10, 1), p(50, 2), 100_000))
        assertEquals(10, resumePosition(p(10, 5), p(50, 2), 100_000))
    }

    @Test fun aTieGoesToTheServer() = assertEquals(10, resumePosition(p(10, 5), p(50, 5), 100_000))

    @Test fun aFinishedWinnerStartsOver() = assertEquals(0, resumePosition(p(10, 1), p(99_000, 9, finished = true), 100_000))

    @Test fun clampsToTheLengthAndHandlesNothingSaved() {
        assertEquals(100_000, resumePosition(null, p(500_000, 1), 100_000))
        assertEquals(0, resumePosition(null, null, 100_000))
        assertEquals(7, resumePosition(p(7, 1), null, 0))
    }
}

class BatteryPolicyTest {
    @Test fun offloadAtNormalSpeedWhateverTheScreen() {
        // The screen never changes it: a mode change mid-playback is an audible skip.
        assertTrue(BatteryPolicy.offloadEnabled(speed = 1f))
        assertFalse(BatteryPolicy.offloadEnabled(speed = 1.25f))
    }

    @Test fun localFilesDoNotHoldTheWifiRadio() {
        assertEquals(androidx.media3.common.C.WAKE_MODE_LOCAL, BatteryPolicy.wakeMode(true))
        assertEquals(androidx.media3.common.C.WAKE_MODE_NETWORK, BatteryPolicy.wakeMode(false))
    }
}

class RadioManagerTest {
    private val api = FakePlaybackApi()
    private val radio = RadioManager(api)

    @Test fun startFetchesTheFirstBatchAndRemembersTheSession() = runTest {
        api.radioAnswer = { RadioResponse(listOf(track("a"), track("b")), "tok1", "Song A") }
        val batch = radio.start(RadioSeed("track", "a"))!!
        assertEquals("Song A", batch.seedTitle)
        assertEquals(25, api.radioRequests.single().limit)
        assertEquals("tok1", batch.session.session)
        assertEquals(listOf("a", "b"), batch.session.exclude())
    }

    @Test fun refillSendsExcludeAndSessionAndFiltersSeenTracks() = runTest {
        api.radioAnswer = { RadioResponse(listOf(track("a"), track("b")), "tok1", "S") }
        val s = radio.start(RadioSeed("album", "al"))!!.session
        api.radioAnswer = { RadioResponse(listOf(track("b"), track("c")), "tok2", "S") }
        val more = radio.refill(s)!!
        assertEquals(listOf("c"), more.map { it.id })
        val req = api.radioRequests.last()
        assertEquals(listOf("a", "b"), req.exclude)
        assertEquals("tok1", req.session)
        assertEquals("tok2", s.session)
    }

    @Test fun anEmptyBatchEndsTheRadio() = runTest {
        api.radioAnswer = { RadioResponse(listOf(track("a")), "t", "S") }
        val s = radio.start(RadioSeed("liked"))!!.session
        api.radioAnswer = { RadioResponse(listOf(track("a")), "t", "S") }
        assertNull(radio.refill(s))
        assertFalse(s.active)
        val calls = api.radioRequests.size
        assertNull(radio.refill(s))
        assertEquals(calls, api.radioRequests.size)
    }

    @Test fun failuresAreSwallowed() = runTest {
        api.radioAnswer = { throw java.io.IOException("offline") }
        assertNull(radio.start(RadioSeed("liked")))
    }

    @Test fun autoplaySeedsWithTheLastFiveDistinctStartedTracks() = runTest {
        api.radioAnswer = { RadioResponse(listOf(track("x")), "t", "Similar") }
        val started = listOf("1", "2", "3", "2", "4", "5", "6", "7")
        radio.autoplay(started, queueIds = listOf("1", "2", "3", "4", "5", "6", "7"))!!
        val req = api.radioRequests.single()
        assertEquals("tracks", req.seed.type)
        assertEquals(listOf("2", "4", "5", "6", "7"), req.seed.ids)
        assertEquals(listOf("1", "2", "3", "4", "5", "6", "7"), req.exclude)
    }

    @Test fun autoplayRules() {
        assertTrue(RadioManager.autoplayAllowed(null))
        assertTrue(RadioManager.autoplayAllowed(true))
        assertFalse(RadioManager.autoplayAllowed(false))
        assertTrue(RadioManager.canAutoplayFrom(QueueContext("album", "a", "A")))
        assertTrue(RadioManager.canAutoplayFrom(QueueContext("liked")))
        assertFalse(RadioManager.canAutoplayFrom(QueueContext("radio")))
        assertFalse(RadioManager.canAutoplayFrom(QueueContext("album", virtual = true)))
        assertFalse(RadioManager.canAutoplayFrom(QueueContext("genre", "g")))
        assertFalse(RadioManager.canAutoplayFrom(null))
    }
}
