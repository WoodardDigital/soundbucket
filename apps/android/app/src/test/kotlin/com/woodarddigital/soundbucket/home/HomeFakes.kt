package com.woodarddigital.soundbucket.home

import com.woodarddigital.soundbucket.core.data.HomeData
import com.woodarddigital.soundbucket.core.model.AlbumSummary
import com.woodarddigital.soundbucket.core.model.ArtistRef
import com.woodarddigital.soundbucket.core.model.EpisodeProgress
import com.woodarddigital.soundbucket.core.model.EpisodeSummary
import com.woodarddigital.soundbucket.core.model.ShortcutTile
import com.woodarddigital.soundbucket.books.book
import com.woodarddigital.soundbucket.books.progress

/** 2026-11-22 18:30 UTC: "Good evening" in UTC-free terms is tested separately; this is just a fixed instant. */
const val NOW = 1_795_372_200_000L

fun episode(
    id: String,
    title: String,
    show: String,
    pubDate: Long = NOW - 3_600_000,
    durationMs: Long? = 2_760_000,
    progress: EpisodeProgress? = null,
) = EpisodeSummary(
    id = id,
    podcastId = "pod-$show".lowercase().replace(' ', '-'),
    podcastTitle = show,
    libraryId = "lib-pods",
    title = title,
    pubDate = pubDate,
    durationMs = durationMs,
    progress = progress,
)

fun album(id: String, title: String, artist: String) = AlbumSummary(
    id = id,
    libraryId = "lib-music",
    title = title,
    albumArtist = ArtistRef("art-$id", artist),
)

/** A rich home payload: two books and an episode in progress, new episodes, books and albums, and every tile kind. */
fun richHome(): HomeData = HomeData(
    continueListening = listOf(
        book("b1", "Pride and Prejudice", progress = progress(25_850_000)),
        episode("e1", "Ep. 214: Night trains", "Field Notes", progress = EpisodeProgress(1_100_000, 2_760_000)),
        book("b2", "Moby-Dick", authors = listOf("Herman Melville"), progress = progress(7_500_000, durationMs = 70_000_000), durationMs = 70_000_000),
    ),
    recentlyAdded = listOf(
        book("b3", "The Odyssey", authors = listOf("Homer")),
        album("a1", "Nocturnes", "Chopin"),
        book("b4", "Dracula", authors = listOf("Bram Stoker")),
        album("a2", "Goldberg Variations", "Glenn Gould"),
    ),
    shortcuts = listOf(
        ShortcutTile("playlist", "pl1", "Road trip"),
        ShortcutTile("album", "a2", "Goldberg Variations"),
        ShortcutTile("liked", "liked", "Liked songs"),
        ShortcutTile("book", "b5", "Frankenstein"),
    ),
    newEpisodes = listOf(
        episode("e2", "Ep. 215: The lighthouse keepers", "Field Notes", pubDate = NOW - 2 * 3_600_000, durationMs = 2_760_000),
        episode("e3", "How bridges fail", "Load Path", pubDate = NOW - 26 * 3_600_000, durationMs = 3_840_000),
    ),
)
