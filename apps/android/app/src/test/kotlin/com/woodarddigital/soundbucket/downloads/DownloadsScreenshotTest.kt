package com.woodarddigital.soundbucket.downloads

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.background
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.woodarddigital.soundbucket.core.database.entity.AutoRuleEntity
import com.woodarddigital.soundbucket.core.database.entity.AutoRuleKind
import com.woodarddigital.soundbucket.core.database.entity.DownloadKind
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.download.DownloadStatus
import com.woodarddigital.soundbucket.downloads.DlFixtures as F
import com.woodarddigital.soundbucket.screenshot.ScreenSize
import com.woodarddigital.soundbucket.screenshot.ScreenshotTest
import com.woodarddigital.soundbucket.screenshot.ScreenshotTheme
import org.junit.Test

class DownloadsScreenshotTest : ScreenshotTest() {
    private val tall = ScreenSize.phoneTall(2300)
    private val actions = DownloadsActions()

    @Test fun overview() = screenshots.assertScreen("downloads_overview", size = tall) { DownloadsContent(F.sampleState, actions) }

    @Test fun overviewTablet() = screenshots.assertScreen(
        "downloads_overview",
        themes = listOf(ScreenshotTheme.Modern, ScreenshotTheme.ClassicLight),
        size = ScreenSize.Tablet,
    ) { DownloadsContent(F.sampleState, actions) }

    @Test fun empty() = screenshots.assertScreen("downloads_empty") { DownloadsContent(F.emptyState, actions) }

    @Test fun loading() = screenshots.assertScreen("downloads_loading", themes = listOf(ScreenshotTheme.Modern)) {
        DownloadsContent(DownloadsUiState(loaded = false), actions)
    }

    @Test fun activeStates() = screenshots.assertScreen("downloads_active", size = ScreenSize.phoneTall(1300)) {
        DownloadsContent(
            F.emptyState.copy(
                usedBytes = 310 * F.MB,
                active = listOf(
                    DownloadRow("book:b1", "book", "b1", "Dracula", "Bram Stoker", null, F.downloading),
                    DownloadRow("album:a1", "album", "a1", "Nocturnes", "Chopin", null, F.queued),
                    DownloadRow("playlist:p1", "playlist", "p1", "Road trip", "40 songs", null, F.paused),
                    DownloadRow("album:a2", "album", "a2", "Kind of Blue", "Miles Davis", null, F.forbidden),
                    DownloadRow("episode:e1", "episode", "e1", "How bridges fail", "Load Path", null, F.unsupported, podcastId = "p2"),
                ),
            ),
            actions,
        )
    }

    @Test fun noLimitAndExternalStorage() = screenshots.assertScreen("downloads_no_limit", themes = listOf(ScreenshotTheme.Modern, ScreenshotTheme.ClassicLight), size = ScreenSize.phoneTall(1100)) {
        DownloadsContent(
            F.sampleState.copy(
                capBytes = 0, wifiOnly = false, chargingOnly = false, externalAvailable = true, externalStorage = true,
                active = emptyList(), books = emptyList(), albums = emptyList(), playlists = emptyList(), rules = emptyList(),
            ),
            actions,
        )
    }

    @Test fun overTheLimit() = screenshots.assertScreen("downloads_full", themes = listOf(ScreenshotTheme.Modern), size = ScreenSize.phoneTall(900)) {
        DownloadsContent(F.emptyState.copy(usedBytes = 5 * F.GB, capBytes = 5 * F.GB), actions)
    }
}

class DownloadControlsScreenshotTest : ScreenshotTest() {
    @Composable private fun Labelled(label: String, content: @Composable () -> Unit) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(label, color = SbTheme.colors.muted, fontSize = 12.sp, modifier = Modifier.padding(end = 4.dp).weight(1f))
            content()
        }
    }

    @Composable private fun Page(content: @Composable () -> Unit) {
        Column(Modifier.fillMaxWidth().background(SbTheme.colors.bg).padding(vertical = 16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) { content() }
    }

    @Test fun albumAndEpisodeButtons() = screenshots.assertScreen("download_button_states", size = ScreenSize.phoneTall(520)) {
        Page {
            listOf(
                "Not downloaded" to F.none, "Waiting" to F.queued, "Downloading 39%" to F.downloading, "Downloaded" to F.complete,
                "Cancelled" to F.paused, "Failed" to F.error, "Can't extract audio" to F.unsupported,
            ).forEach { (label, status) -> Labelled(label) { DownloadButtonView(status, true, "Nocturnes") } }
        }
    }

    @Test fun albumNotes() = screenshots.assertScreen("download_note_states", size = ScreenSize.phoneTall(520)) {
        Page {
            listOf<Pair<String, DownloadStatus>>(
                "idle" to F.none, "queued" to F.queued, "downloading" to F.downloading, "done" to F.complete,
                "stale" to F.stale, "skipped" to F.skipped, "failed" to F.error,
            ).forEach { (_, status) -> Column(Modifier.padding(horizontal = 16.dp)) { DownloadNoteView(status, "album", true) } }
        }
    }

    @Test fun bookBlocks() = screenshots.assertScreen("book_download_states", size = ScreenSize.phoneTall(1000)) {
        Page {
            listOf(F.none, F.downloading, F.complete, F.stale, F.error).forEach { status ->
                Column(Modifier.padding(horizontal = 16.dp)) { BookDownloadBlockView(status, "Emma", 482 * F.MB, true) }
            }
        }
    }

    @Test fun ruleCards() = screenshots.assertScreen("auto_rule_cards", size = ScreenSize.phoneTall(1150)) {
        Page {
            Column(Modifier.padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                AutoRuleCardView(AutoRuleKind.PODCAST, null)
                AutoRuleCardView(AutoRuleKind.PODCAST, AutoRuleEntity("podcast:p1", AutoRuleKind.PODCAST, "p1", "Field Notes", 3, 7, 1))
                AutoRuleCardView(AutoRuleKind.LIKED, AutoRuleEntity("liked", AutoRuleKind.LIKED, "liked", "Liked Songs", 0, null, 1))
                AutoRuleCardView(AutoRuleKind.PLAYLIST, null)
            }
        }
    }

    @Test fun downloadingTablet() = screenshots.assertScreen(
        "book_download_states",
        themes = listOf(ScreenshotTheme.Modern),
        size = ScreenSize.Tablet,
    ) {
        Page { Column(Modifier.padding(horizontal = 16.dp)) { BookDownloadBlockView(F.downloading, "Emma", 482 * F.MB, true) } }
    }
}

/** The download controls where the web puts them: book detail, album, playlist, Liked songs and episode rows. */
class DownloadPlacementScreenshotTest : ScreenshotTest() {
    private val ui = FakeDownloadUi()
    private val tall = ScreenSize.phoneTall(1500)

    @Composable private fun With(content: @Composable () -> Unit) =
        androidx.compose.runtime.CompositionLocalProvider(LocalDownloadUi provides ui) { content() }

    private val album = com.woodarddigital.soundbucket.music.MusicFixtures.albumDetail.copy(canDownload = true)
    private val playlist = com.woodarddigital.soundbucket.music.MusicFixtures.manualPlaylist.let { p ->
        p.copy(tracks = p.tracks.map { it.copy(canDownload = true) })
    }
    private val liked = com.woodarddigital.soundbucket.music.MusicFixtures.likedList.let { l ->
        l.copy(tracks = l.tracks.map { it.copy(canDownload = true) })
    }

    private fun albumScreen() = @Composable {
        With {
            com.woodarddigital.soundbucket.music.AlbumContent(
                com.woodarddigital.soundbucket.music.AlbumUiState(com.woodarddigital.soundbucket.music.DetailState.Ready(album)),
                {}, {}, {}, {}, {}, {},
            )
        }
    }

    @Test fun albumNotDownloaded() {
        ui.set(DownloadKind.ALBUM, album.id, F.none)
        screenshots.assertScreen("album_download_idle", size = tall, content = albumScreen())
    }

    @Test fun albumDownloading() {
        ui.set(DownloadKind.ALBUM, album.id, F.downloading)
        screenshots.assertScreen("album_download_running", themes = listOf(ScreenshotTheme.Modern, ScreenshotTheme.ClassicLight), size = tall, content = albumScreen())
    }

    @Test fun albumDownloadedButChanged() {
        ui.set(DownloadKind.ALBUM, album.id, F.stale)
        screenshots.assertScreen("album_download_stale", themes = listOf(ScreenshotTheme.Modern, ScreenshotTheme.ClassicDark), size = tall, content = albumScreen())
    }

    @Test fun playlistDownloadedWithARule() {
        ui.set(DownloadKind.PLAYLIST, playlist.id, F.skipped)
        ui.setRule("playlist:${playlist.id}", AutoRuleEntity("playlist:${playlist.id}", AutoRuleKind.PLAYLIST, playlist.id, playlist.name, 0, null, 1))
        screenshots.assertScreen("playlist_download_rule", size = tall) {
            With {
                com.woodarddigital.soundbucket.music.PlaylistContent(
                    com.woodarddigital.soundbucket.music.PlaylistUiState(com.woodarddigital.soundbucket.music.DetailState.Ready(playlist)),
                    {}, {}, {}, {},
                )
            }
        }
    }

    @Test fun likedSongsDownload() {
        ui.set(DownloadKind.LIKED, DownloadKind.LIKED, F.error)
        screenshots.assertScreen("liked_download_error", themes = listOf(ScreenshotTheme.Modern, ScreenshotTheme.ClassicLight), size = tall) {
            With {
                com.woodarddigital.soundbucket.music.LikedContent(
                    com.woodarddigital.soundbucket.music.LikedUiState(load = com.woodarddigital.soundbucket.music.DetailState.Ready(liked)),
                    {}, {}, {}, {}, {}, {}, {},
                )
            }
        }
    }

    @Test fun bookDetailDownloading() {
        ui.set(DownloadKind.BOOK, "b1", F.downloading)
        screenshots.assertScreen("book_download_running", size = tall) {
            With {
                com.woodarddigital.soundbucket.books.BookDetailContent(
                    com.woodarddigital.soundbucket.books.BookDetailUiState(
                        com.woodarddigital.soundbucket.books.BookDetailPhase.Content, null,
                        com.woodarddigital.soundbucket.books.bookDetail().copy(canDownload = true), true,
                    ),
                )
            }
        }
    }

    @Test fun bookDetailDownloaded() {
        ui.set(DownloadKind.BOOK, "b1", F.complete)
        screenshots.assertScreen("book_download_done", themes = listOf(ScreenshotTheme.Modern, ScreenshotTheme.ClassicLight), size = tall) {
            With {
                com.woodarddigital.soundbucket.books.BookDetailContent(
                    com.woodarddigital.soundbucket.books.BookDetailUiState(
                        com.woodarddigital.soundbucket.books.BookDetailPhase.Content, null,
                        com.woodarddigital.soundbucket.books.bookDetail().copy(canDownload = true), true,
                    ),
                )
            }
        }
    }

    @Test fun podcastDetailWithEpisodeTogglesAndTheRuleCard() {
        ui.set(DownloadKind.EPISODE, "e1", F.complete)
        ui.set(DownloadKind.EPISODE, "e2", F.downloading)
        ui.set(DownloadKind.EPISODE, "e3", F.error)
        ui.setRule("podcast:p1", AutoRuleEntity("podcast:p1", AutoRuleKind.PODCAST, "p1", "Field Notes", 3, 7, 1))
        val eps = listOf("e1", "e2", "e3", "e4").map { com.woodarddigital.soundbucket.podcasts.episode(it, podcastId = "p1").copy(canDownload = it != "e4") }
        screenshots.assertScreen("podcast_download_toggles", size = ScreenSize.phoneTall(1500)) {
            With {
                com.woodarddigital.soundbucket.podcasts.PodcastDetailContent(
                    com.woodarddigital.soundbucket.podcasts.PodcastDetailUiState.Ready(
                        com.woodarddigital.soundbucket.podcasts.detail().copy(canDownload = true), eps,
                    ),
                    onBack = {}, onRetry = {}, onRefresh = {}, onSort = {}, onLoadMore = {}, onOpenEpisode = {}, onCloseEpisode = {},
                    now = com.woodarddigital.soundbucket.podcasts.NOW,
                )
            }
        }
    }
}
