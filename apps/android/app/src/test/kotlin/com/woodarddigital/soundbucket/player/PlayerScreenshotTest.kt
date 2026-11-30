package com.woodarddigital.soundbucket.player

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.background
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.player.NoopPlayerClient
import com.woodarddigital.soundbucket.screenshot.ScreenshotTest
import org.junit.Test

/** The mini player and the three full players, in Modern, Classic light and Classic dark. */
class PlayerScreenshotTest : ScreenshotTest() {
    private val client = NoopPlayerClient
    private val mini = com.woodarddigital.soundbucket.screenshot.ScreenSize(393, 96)

    @Test fun miniBook() = screenshots.assertScreen("player_mini_book", size = mini) {
        Box(Modifier.fillMaxSize().background(SbTheme.colors.bg), contentAlignment = Alignment.BottomCenter) {
            MiniPlayer(PlayerFixtures.book, PlayerFixtures.BOOK_POSITION, client, onOpen = {})
        }
    }

    @Test fun miniMusicPaused() = screenshots.assertScreen("player_mini_music", size = mini) {
        Box(Modifier.fillMaxSize().background(SbTheme.colors.bg), contentAlignment = Alignment.BottomCenter) {
            Column { MiniPlayer(PlayerFixtures.music.copy(isPlaying = false), 70_000, client, onOpen = {}) }
        }
    }

    @Test fun miniError() = screenshots.assertScreen("player_mini_error", size = mini) {
        Box(Modifier.fillMaxSize().background(SbTheme.colors.bg), contentAlignment = Alignment.BottomCenter) {
            MiniPlayer(PlayerFixtures.episode.copy(error = "Can't play. Check your connection."), 0, client, onOpen = {})
        }
    }

    @Test fun fullBook() = screenshots.assertScreen("player_full_book") {
        BookPlayerContent(PlayerFixtures.book, PlayerFixtures.BOOK_POSITION, client, onCollapse = {}, extras = SpokenExtras())
    }

    @Test fun fullBookError() = screenshots.assertScreen("player_full_book_error") {
        BookPlayerContent(PlayerFixtures.book.copy(isPlaying = false, error = "Can't play. Check your connection."), 0, client, {}, SpokenExtras())
    }

    @Test fun fullMusic() = screenshots.assertScreen("player_full_music") {
        MusicPlayerContent(PlayerFixtures.music, 72_000, client, onCollapse = {}, extras = MusicExtras())
    }

    @Test fun fullEpisode() = screenshots.assertScreen("player_full_episode") {
        EpisodePlayerContent(PlayerFixtures.episode, 900_000, client, onCollapse = {}, extras = SpokenExtras())
    }

    @Test fun sheets() = screenshots.assertScreen("player_sheets", size = com.woodarddigital.soundbucket.screenshot.ScreenSize.phoneTall(1700)) {
        Column(Modifier.fillMaxSize().background(SbTheme.colors.surface2)) {
            SpeedSheetContent(1.25f, onPick = {})
            SleepSheetContent(PlayerFixtures.book.sleep, hasChapters = true, onPick = {})
            ChaptersSheetContent(PlayerFixtures.chapters, 1, onPick = {})
        }
    }
}
