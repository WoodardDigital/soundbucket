package com.woodarddigital.soundbucket.downloads

import com.woodarddigital.soundbucket.core.database.entity.AutoRuleEntity
import com.woodarddigital.soundbucket.core.database.entity.AutoRuleKind
import com.woodarddigital.soundbucket.core.database.entity.DownloadEntity
import com.woodarddigital.soundbucket.core.database.entity.DownloadState
import com.woodarddigital.soundbucket.core.download.DlPhase
import com.woodarddigital.soundbucket.core.download.DownloadStatus
import com.woodarddigital.soundbucket.core.download.toStatus
import com.woodarddigital.soundbucket.downloads.DlFixtures as F
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class DownloadTextTest {
    @Test fun anIdleAlbumSaysItStreams() {
        assertEquals(DownloadText.IDLE, DownloadText.note(F.none, "album"))
    }

    @Test fun progressNotesCountFilesAndPercent() {
        assertEquals("Downloading · 1 of 3 songs · 39%", DownloadText.note(F.downloading, "album"))
        assertEquals("Waiting to download", DownloadText.note(F.queued, "album"))
        assertEquals("Waiting for Wi-Fi to download", DownloadText.note(F.queued, "album", wifiOnly = true))
        assertEquals("Paused · 1 of 3 songs", DownloadText.note(F.paused, "album"))
    }

    @Test fun doneStaleGoneSkippedAndErrorNotes() {
        assertEquals("Downloaded to this phone", DownloadText.note(F.complete, "album"))
        assertEquals("Album changed. Update to match.", DownloadText.note(F.stale, "album"))
        assertEquals("Playlist changed. Update to match.", DownloadText.note(F.stale, "playlist"))
        assertEquals("No longer on the server", DownloadText.note(F.gone, "album"))
        assertEquals("Downloaded to this phone · 4 songs can't be downloaded", DownloadText.note(F.skipped, "playlist"))
        assertEquals("Not enough space", DownloadText.note(F.error, "album"))
    }

    @Test fun theBookBlockWording() {
        assertEquals("Waiting to download", DownloadText.bookStatus(F.queued))
        assertEquals("Downloading 39% · 190 MB of 480 MB", DownloadText.bookStatus(F.downloading))
        assertEquals("Downloaded · 480 MB on this device", DownloadText.bookStatus(F.complete))
        assertEquals("Not enough space", DownloadText.bookStatus(F.error))
        assertEquals("Paused", DownloadText.bookStatus(F.paused))
    }

    @Test fun theActiveRowMeta() {
        assertEquals("Waiting for Wi-Fi", DownloadText.activeMeta(F.queued, true))
        assertEquals("Waiting to start", DownloadText.activeMeta(F.queued, false))
        assertEquals("1 of 3 files · 190 MB of 480 MB", DownloadText.activeMeta(F.downloading, true))
        assertEquals("Downloads aren't allowed here", DownloadText.activeMeta(F.forbidden, true))
    }

    @Test fun statusFollowsTheRecordAndFlagsRetryability() {
        val e = DownloadEntity("album:a", "album", "a", "A", state = DownloadState.ERROR, error = "x", errorCode = "unsupported_audio_codec", addedAt = 1)
        assertEquals(DlPhase.Error, e.toStatus().phase)
        assertFalse(e.toStatus().retryable)
        assertTrue(e.copy(errorCode = "network").toStatus().retryable)
        assertEquals(DownloadStatus.None, (null as DownloadEntity?).toStatus())
        assertEquals(DlPhase.Paused, e.copy(state = DownloadState.PAUSED).toStatus().phase)
        assertEquals(100, e.copy(state = DownloadState.COMPLETE, totalBytes = 10, doneBytes = 10).toStatus().percent)
    }

    @Test fun sectionsSplitActiveFromDoneAndGroupByKind() {
        val g = listOf(
            DownloadEntity("book:b", "book", "b", "B", state = DownloadState.COMPLETE, addedAt = 1),
            DownloadEntity("album:a", "album", "a", "A", state = DownloadState.COMPLETE, addedAt = 1),
            DownloadEntity("liked", "liked", "liked", "Liked", state = DownloadState.COMPLETE, addedAt = 1),
            DownloadEntity("playlist:p", "playlist", "p", "P", state = DownloadState.COMPLETE, addedAt = 1),
            DownloadEntity("episode:e", "episode", "e", "E", state = DownloadState.COMPLETE, addedAt = 1, podcastId = "pp"),
            DownloadEntity("episode:f", "episode", "f", "F", state = DownloadState.ERROR, addedAt = 1),
            DownloadEntity("book:c", "book", "c", "C", state = DownloadState.PAUSED, addedAt = 1),
        )
        val s = sectionsOf(g)
        assertEquals(listOf("episode:f", "book:c"), s.active.map { it.id })
        assertEquals(listOf("book:b"), s.books.map { it.id })
        assertEquals(listOf("album:a"), s.albums.map { it.id })
        assertEquals(listOf("liked", "playlist:p"), s.playlists.map { it.id })
        assertEquals(listOf("episode:e"), s.episodes.map { it.id })
        assertFalse(s.isEmpty)
        assertTrue(DownloadsUiState().isEmpty)
        // an episode shows its show's art
        assertEquals("pp", s.episodes.single().coverId)
        assertEquals("b", s.books.single().coverId)
    }

    @Test fun theStorageBarFillsAgainstTheLimitOrWhatIsLeft() {
        assertEquals(0.5f, DownloadsUiState(usedBytes = 5, capBytes = 10).usedFraction, 0.001f)
        assertEquals(1f, DownloadsUiState(usedBytes = 50, capBytes = 10).usedFraction, 0.001f)
        assertEquals(0.25f, DownloadsUiState(usedBytes = 10, freeBytes = 30).usedFraction, 0.001f)
        assertEquals(0f, DownloadsUiState().usedFraction, 0.001f)
    }

    @Test fun ruleSummaries() {
        assertEquals("Newest 3 unplayed · delete played after 7 days", AutoRuleEntity("a", AutoRuleKind.PODCAST, "p", "S", 3, 7, 1).summary())
        assertEquals("Newest 1 unplayed · delete played after 1 day", AutoRuleEntity("a", AutoRuleKind.PODCAST, "p", "S", 1, 1, 1).summary())
        assertEquals("Newest 2 unplayed", AutoRuleEntity("a", AutoRuleKind.PODCAST, "p", "S", 2, null, 1).summary())
        assertEquals("Keeps all liked songs", AutoRuleEntity("liked", AutoRuleKind.LIKED, "liked", "L", 0, null, 1).summary())
    }

    @Test fun capChoicesStartAtNoLimit() {
        assertEquals(0L to "No limit", CAP_OPTIONS.first())
        assertTrue(CAP_OPTIONS.any { it.second == "10 GB" && it.first == 10_000_000_000L })
    }

    @Test fun removeBodiesMatchTheKind() {
        assertTrue(removeBody("album").contains("shared with another download"))
        assertTrue(removeBody("book").contains("stays on the server"))
    }
}
