package com.woodarddigital.soundbucket.search

import com.woodarddigital.soundbucket.books.book
import com.woodarddigital.soundbucket.books.progress
import com.woodarddigital.soundbucket.home.NOW
import com.woodarddigital.soundbucket.home.album
import com.woodarddigital.soundbucket.home.episode
import com.woodarddigital.soundbucket.music.MusicFixtures as F
import com.woodarddigital.soundbucket.podcasts.show
import com.woodarddigital.soundbucket.screenshot.ScreenSize
import com.woodarddigital.soundbucket.screenshot.ScreenshotTest
import com.woodarddigital.soundbucket.screenshot.ScreenshotTheme
import org.junit.Test

class SearchScreenshotTest : ScreenshotTest() {
    private fun content(state: SearchUiState) = @androidx.compose.runtime.Composable {
        SearchContent(state, {}, {}, {}, {}, {}, {}, {}, {}, {}, now = NOW)
    }

    private val results = SearchBody.Results(
        books = listOf(
            book("b1", "Pride and Prejudice", progress = progress(10_000_000)),
            book("b2", "Prejudice and Pride", authors = listOf("A. Reverser")),
        ),
        booksTotal = 2,
        shows = listOf(show("p1", "Field Notes")),
        episodes = listOf(episode("e1", "Ep. 215: Pride of lighthouses", "Field Notes")),
        albums = listOf(album("a1", "Pride", "U2"), album("a2", "Prideful", "Nina")),
        artists = F.artists.take(2),
        songs = F.songs.take(3),
        playlists = F.playlists.take(1),
    )

    @Test fun hint() = screenshots.assertScreen("search_hint") { content(SearchUiState())() }

    @Test fun results() = screenshots.assertScreen("search_results", size = ScreenSize.phoneTall(2300)) {
        content(SearchUiState("pride", "pride", true, results, canRequest = true))()
    }

    @Test fun booksOnly() = screenshots.assertScreen("search_books", themes = listOf(ScreenshotTheme.Modern, ScreenshotTheme.ClassicLight)) {
        content(SearchUiState("pride", "pride", false, results.copy(shows = emptyList(), episodes = emptyList(), albums = emptyList(), artists = emptyList(), songs = emptyList(), playlists = emptyList())))()
    }

    @Test fun none() = screenshots.assertScreen("search_none") { content(SearchUiState("zzz", "zzz", true, SearchBody.None("zzz")))() }

    @Test fun searching() = screenshots.assertScreen("search_searching") { content(SearchUiState("pri", "pri", true, SearchBody.Searching))() }

    @Test fun error() = screenshots.assertScreen("search_error") { content(SearchUiState("pri", "pri", true, SearchBody.Error("Can't reach the server.")))() }
}
