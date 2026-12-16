package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.database.EntityJson
import com.woodarddigital.soundbucket.core.database.RefJson
import com.woodarddigital.soundbucket.core.database.SeriesJson
import com.woodarddigital.soundbucket.core.database.entity.AlbumEntity
import com.woodarddigital.soundbucket.core.database.entity.AlbumSummaryRow
import com.woodarddigital.soundbucket.core.database.entity.ArtistEntity
import com.woodarddigital.soundbucket.core.database.entity.BookChapterEntity
import com.woodarddigital.soundbucket.core.database.entity.BookEntity
import com.woodarddigital.soundbucket.core.database.entity.BookFileEntity
import com.woodarddigital.soundbucket.core.database.entity.BookSummaryRow
import com.woodarddigital.soundbucket.core.database.entity.BookmarkEntity
import com.woodarddigital.soundbucket.core.database.entity.EpisodeEntity
import com.woodarddigital.soundbucket.core.database.entity.EpisodeSummaryRow
import com.woodarddigital.soundbucket.core.database.entity.EpisodeWithProgress
import com.woodarddigital.soundbucket.core.database.entity.GenreEntity
import com.woodarddigital.soundbucket.core.database.entity.LibraryEntity
import com.woodarddigital.soundbucket.core.database.entity.PlaylistEntity
import com.woodarddigital.soundbucket.core.database.entity.PlaylistSummaryRow
import com.woodarddigital.soundbucket.core.database.entity.PodcastEntity
import com.woodarddigital.soundbucket.core.database.entity.PodcastSummaryRow
import com.woodarddigital.soundbucket.core.database.entity.ProgressEntity
import com.woodarddigital.soundbucket.core.database.entity.ProgressTargetType
import com.woodarddigital.soundbucket.core.database.entity.TrackEntity
import com.woodarddigital.soundbucket.core.model.AlbumDetail
import com.woodarddigital.soundbucket.core.model.AlbumSummary
import com.woodarddigital.soundbucket.core.model.ArtistRef
import com.woodarddigital.soundbucket.core.model.ArtistSummary
import com.woodarddigital.soundbucket.core.model.Bookmark
import com.woodarddigital.soundbucket.core.model.Chapter
import com.woodarddigital.soundbucket.core.model.EpisodeDetail
import com.woodarddigital.soundbucket.core.model.EpisodeProgress
import com.woodarddigital.soundbucket.core.model.EpisodeSummary
import com.woodarddigital.soundbucket.core.model.GenreRef
import com.woodarddigital.soundbucket.core.model.GenreSummary
import com.woodarddigital.soundbucket.core.model.ItemDetail
import com.woodarddigital.soundbucket.core.model.ItemFile
import com.woodarddigital.soundbucket.core.model.ItemProgress
import com.woodarddigital.soundbucket.core.model.ItemSummary
import com.woodarddigital.soundbucket.core.model.MeLibrary
import com.woodarddigital.soundbucket.core.model.PersonRef
import com.woodarddigital.soundbucket.core.model.PlaylistDetail
import com.woodarddigital.soundbucket.core.model.PlaylistSummary
import com.woodarddigital.soundbucket.core.model.PodcastDetail
import com.woodarddigital.soundbucket.core.model.PodcastSummary
import com.woodarddigital.soundbucket.core.model.ProgressRow
import com.woodarddigital.soundbucket.core.model.Retention
import com.woodarddigital.soundbucket.core.model.SeriesRef
import com.woodarddigital.soundbucket.core.model.TrackSummary
import kotlinx.serialization.json.JsonObject

// Wire model <-> Room entity mappers. Internal: the UI only sees wire models (core:model), never entities.

// --- libraries ---

internal fun MeLibrary.toEntity(position: Int = 0) = LibraryEntity(
    id = id,
    name = name,
    // A legacy book + sermons library is cached as `sermon`, so every query only needs `kind = 'sermon'`.
    kind = if (isSermons) "sermon" else kind,
    role = role,
    canDownload = canDownload,
    canUpload = canUpload ?: false,
    owned = owned ?: false,
    storageType = storageType ?: "s3",
    isPrivate = isPrivate ?: false,
    sharedBy = sharedBy,
    position = position,
    bookLayout = bookLayout,
)

internal fun LibraryEntity.toModel() = MeLibrary(
    id = id,
    name = name,
    kind = kind,
    role = role,
    canDownload = canDownload,
    canUpload = canUpload,
    owned = owned,
    storageType = storageType,
    isPrivate = isPrivate,
    sharedBy = sharedBy,
    bookLayout = bookLayout,
)

// --- people / refs ---

private fun List<PersonRef>.toRefs() = map { RefJson(it.id, it.name) }
private fun List<RefJson>.toPeople() = map { PersonRef(it.id, it.name) }
private fun List<ArtistRef>.toArtistRefs() = map { RefJson(it.id, it.name) }
private fun List<GenreRef>.toGenreRefs() = map { RefJson(it.id, it.name) }

// --- books ---

internal fun ItemSummary.toRow() = BookSummaryRow(
    id = id,
    libraryId = libraryId,
    title = title,
    subtitle = subtitle,
    authorsJson = EntityJson.refs(authors.toRefs()),
    narratorsJson = EntityJson.refs(narrators.toRefs()),
    seriesJson = EntityJson.series(series.map { SeriesJson(it.id, it.name, it.sequence) }),
    authorsText = EntityJson.namesText(authors.toRefs()),
    durationMs = durationMs,
    coverHash = coverHash,
    addedAt = addedAt,
    publishYear = publishYear,
)

internal fun ItemDetail.toEntity(fetchedAt: Long) = BookEntity(
    id = id,
    libraryId = libraryId,
    title = title,
    subtitle = subtitle,
    authorsJson = EntityJson.refs(authors.toRefs()),
    narratorsJson = EntityJson.refs(narrators.toRefs()),
    seriesJson = EntityJson.series(series.map { SeriesJson(it.id, it.name, it.sequence) }),
    authorsText = EntityJson.namesText(authors.toRefs()),
    durationMs = durationMs,
    coverHash = coverHash,
    addedAt = addedAt,
    description = description,
    publishYear = publishYear,
    language = language,
    isbn = isbn,
    asin = asin,
    canDownload = canDownload,
    detailFetchedAt = fetchedAt,
)

internal fun ItemFile.toEntity(itemId: String) = BookFileEntity(
    id = id,
    itemId = itemId,
    idx = idx,
    offsetMs = offsetMs,
    durationMs = durationMs,
    size = size,
    mime = mime,
    codec = codec,
    bitrate = bitrate?.toInt(),
    downloadPath = downloadPath,
)

internal fun BookFileEntity.toModel() = ItemFile(
    id = id,
    idx = idx,
    offsetMs = offsetMs,
    durationMs = durationMs,
    size = size,
    mime = mime,
    codec = codec,
    bitrate = bitrate?.toLong(),
    downloadPath = downloadPath,
)

internal fun Chapter.toEntity(itemId: String) = BookChapterEntity(itemId, idx, startMs, endMs, title)
internal fun BookChapterEntity.toModel() = Chapter(idx, startMs, endMs, title)

internal fun Bookmark.toEntity() = BookmarkEntity(
    id = id,
    itemId = itemId,
    positionMs = positionMs,
    note = note,
    createdAt = createdAt,
    updatedAt = updatedAt,
    deletedAt = deletedAt,
)

internal fun BookmarkEntity.toModel() = Bookmark(id, itemId, positionMs, note, createdAt, updatedAt, deletedAt)

internal fun BookEntity.toSummary(progress: ProgressEntity?) = ItemSummary(
    id = id,
    libraryId = libraryId,
    kind = "book",
    title = title,
    subtitle = subtitle,
    authors = EntityJson.decodeRefs(authorsJson).toPeople(),
    narrators = EntityJson.decodeRefs(narratorsJson).toPeople(),
    series = EntityJson.decodeSeries(seriesJson).map { SeriesRef(it.id, it.name, it.sequence) },
    durationMs = durationMs,
    coverHash = coverHash,
    addedAt = addedAt,
    progress = progress?.toItemProgress(),
    publishYear = publishYear,
)

internal fun BookEntity.toDetail(
    progress: ProgressEntity?,
    files: List<BookFileEntity>,
    chapters: List<BookChapterEntity>,
    bookmarks: List<BookmarkEntity>,
) = ItemDetail(
    id = id,
    libraryId = libraryId,
    kind = "book",
    title = title,
    subtitle = subtitle,
    authors = EntityJson.decodeRefs(authorsJson).toPeople(),
    narrators = EntityJson.decodeRefs(narratorsJson).toPeople(),
    series = EntityJson.decodeSeries(seriesJson).map { SeriesRef(it.id, it.name, it.sequence) },
    durationMs = durationMs,
    coverHash = coverHash,
    addedAt = addedAt,
    progress = progress?.toItemProgress(),
    description = description,
    publishYear = publishYear,
    language = language,
    isbn = isbn,
    asin = asin,
    files = files.map { it.toModel() },
    chapters = chapters.map { it.toModel() },
    bookmarks = bookmarks.map { it.toModel() },
    canDownload = canDownload ?: false,
)

// --- progress ---

internal fun ProgressEntity.toItemProgress() = ItemProgress(positionMs, durationMs, isFinished, clientUpdatedAt)

internal fun ProgressEntity.toEpisodeProgress() = EpisodeProgress(positionMs, durationMs, isFinished, clientUpdatedAt)

/** `finishedAt` is not in summaries; a finished summary gets its write time, which is when it must have finished. */
internal fun ItemProgress.toEntity(targetType: String, targetId: String) = ProgressEntity(
    targetType = targetType,
    targetId = targetId,
    positionMs = positionMs,
    durationMs = durationMs,
    isFinished = isFinished,
    finishedAt = if (isFinished) updatedAt else null,
    clientUpdatedAt = updatedAt,
)

internal fun EpisodeProgress.toEntity(episodeId: String) = ProgressEntity(
    targetType = ProgressTargetType.EPISODE,
    targetId = episodeId,
    positionMs = positionMs,
    durationMs = durationMs,
    isFinished = isFinished,
    finishedAt = if (isFinished) updatedAt else null,
    clientUpdatedAt = updatedAt,
)

internal fun ProgressRow.toEntity() = ProgressEntity(
    targetType = targetType,
    targetId = targetId,
    positionMs = positionMs,
    durationMs = durationMs,
    isFinished = isFinished,
    finishedAt = finishedAt,
    clientUpdatedAt = clientUpdatedAt,
    serverUpdatedAt = serverUpdatedAt,
)

// --- music ---

internal fun AlbumSummary.toRow() = AlbumSummaryRow(
    id = id,
    libraryId = libraryId,
    title = title,
    albumArtistId = albumArtist.id,
    albumArtistName = albumArtist.name,
    year = year,
    type = type,
    trackCount = trackCount,
    durationMs = durationMs,
    coverHash = coverHash,
    addedAt = addedAt,
)

internal fun AlbumDetail.toEntity(fetchedAt: Long) = AlbumEntity(
    id = id,
    libraryId = libraryId,
    title = title,
    albumArtistId = albumArtist.id,
    albumArtistName = albumArtist.name,
    year = year,
    type = type,
    trackCount = trackCount,
    durationMs = durationMs,
    coverHash = coverHash,
    addedAt = addedAt,
    discCount = discCount,
    sizeBytes = sizeBytes,
    canDownload = canDownload,
    genresJson = EntityJson.refs(genres.toGenreRefs()),
    detailFetchedAt = fetchedAt,
)

internal fun AlbumEntity.toSummary() = AlbumSummary(
    id = id,
    libraryId = libraryId,
    title = title,
    albumArtist = ArtistRef(albumArtistId, albumArtistName),
    year = year,
    type = type,
    trackCount = trackCount,
    durationMs = durationMs,
    coverHash = coverHash,
    addedAt = addedAt,
)

internal fun AlbumEntity.toDetail(tracks: List<TrackEntity>) = AlbumDetail(
    id = id,
    libraryId = libraryId,
    title = title,
    albumArtist = ArtistRef(albumArtistId, albumArtistName),
    year = year,
    type = type,
    trackCount = trackCount,
    durationMs = durationMs,
    coverHash = coverHash,
    addedAt = addedAt,
    discCount = discCount ?: 1,
    sizeBytes = sizeBytes ?: 0,
    canDownload = canDownload ?: false,
    genres = EntityJson.decodeRefs(genresJson).map { GenreRef(it.id, it.name) },
    tracks = tracks.map { it.toModel() },
)

internal fun TrackSummary.toEntity() = TrackEntity(
    id = id,
    albumId = albumId,
    albumTitle = albumTitle,
    libraryId = libraryId,
    disc = disc,
    number = number,
    title = title,
    artistsJson = EntityJson.refs(artists.toArtistRefs()),
    artistsText = EntityJson.namesText(artists.toArtistRefs()),
    albumArtistId = albumArtist.id,
    albumArtistName = albumArtist.name,
    durationMs = durationMs,
    size = size,
    mime = mime,
    coverHash = coverHash,
    canDownload = canDownload,
    genresJson = EntityJson.refs(genres.toGenreRefs()),
)

internal fun TrackEntity.toModel() = TrackSummary(
    id = id,
    albumId = albumId,
    albumTitle = albumTitle,
    libraryId = libraryId,
    disc = disc,
    number = number,
    title = title,
    artists = EntityJson.decodeRefs(artistsJson).map { ArtistRef(it.id, it.name) },
    albumArtist = ArtistRef(albumArtistId, albumArtistName),
    durationMs = durationMs,
    size = size,
    mime = mime,
    coverHash = coverHash,
    canDownload = canDownload,
    genres = EntityJson.decodeRefs(genresJson).map { GenreRef(it.id, it.name) },
)

internal fun ArtistSummary.toEntity() = ArtistEntity(id, libraryId, name, albumCount, trackCount, coverAlbumId, coverHash)
internal fun ArtistEntity.toModel() = ArtistSummary(id, libraryId, name, albumCount, trackCount, coverAlbumId, coverHash)

internal fun GenreSummary.toEntity() = GenreEntity(id, libraryId, name, albumCount, trackCount)
internal fun GenreEntity.toModel() = GenreSummary(id, libraryId, name, albumCount, trackCount)

internal fun PlaylistSummary.toRow() = PlaylistSummaryRow(
    id = id,
    name = name,
    trackCount = trackCount,
    durationMs = durationMs,
    updatedAt = updatedAt,
    kind = kind ?: "manual",
    coverAlbumId = coverAlbumId,
    coverHash = coverHash,
)

internal fun PlaylistDetail.toEntity(fetchedAt: Long) = PlaylistEntity(
    id = id,
    name = name,
    trackCount = trackCount,
    durationMs = durationMs,
    updatedAt = updatedAt,
    kind = kind ?: "manual",
    coverAlbumId = coverAlbumId,
    coverHash = coverHash,
    createdAt = createdAt,
    unavailableCount = unavailableCount,
    unavailableIdsJson = EntityJson.strings(unavailableIds),
    rulesJson = rules?.let { StoreJson.json.encodeToString(JsonObject.serializer(), it) },
    contentHash = contentHash,
    detailFetchedAt = fetchedAt,
)

internal fun PlaylistEntity.toSummary() = PlaylistSummary(
    id = id,
    name = name,
    trackCount = trackCount,
    durationMs = durationMs,
    updatedAt = updatedAt,
    kind = kind,
    coverAlbumId = coverAlbumId,
    coverHash = coverHash,
)

internal fun PlaylistEntity.toDetail(tracks: List<TrackEntity>) = PlaylistDetail(
    id = id,
    name = name,
    trackCount = trackCount,
    durationMs = durationMs,
    updatedAt = updatedAt,
    kind = kind,
    coverAlbumId = coverAlbumId,
    coverHash = coverHash,
    createdAt = createdAt ?: 0,
    unavailableCount = unavailableCount ?: 0,
    unavailableIds = EntityJson.decodeStrings(unavailableIdsJson),
    rules = rulesJson?.let { runCatching { StoreJson.json.decodeFromString(JsonObject.serializer(), it) }.getOrNull() },
    contentHash = contentHash,
    tracks = tracks.map { it.toModel() },
)

// --- podcasts ---

internal fun PodcastSummary.toRow() = PodcastSummaryRow(
    id = id,
    libraryId = libraryId,
    title = title,
    author = author,
    coverHash = coverHash,
    storageMode = storageMode,
    episodeCount = episodeCount,
    unplayedCount = unplayedCount,
    latestEpisodeAt = latestEpisodeAt,
    followed = followed,
    feedStatus = feedStatus,
    lastPolledAt = lastPolledAt,
    addedAt = addedAt,
)

internal fun PodcastDetail.toEntity(fetchedAt: Long) = PodcastEntity(
    id = id,
    libraryId = libraryId,
    title = title,
    author = author,
    coverHash = coverHash,
    storageMode = storageMode,
    episodeCount = episodeCount,
    unplayedCount = unplayedCount,
    latestEpisodeAt = latestEpisodeAt,
    followed = followed,
    feedStatus = feedStatus,
    lastPolledAt = lastPolledAt,
    addedAt = addedAt,
    description = description,
    siteUrl = siteUrl,
    language = language,
    explicit = explicit,
    retentionKind = retention.kind,
    retentionValue = retention.value,
    keepVideo = keepVideo,
    canManage = canManage,
    canDownload = canDownload,
    preservedCount = preservedCount,
    storageFullCount = storageFullCount,
    feedUrl = feedUrl,
    lastError = lastError,
    consecutiveFailures = consecutiveFailures,
    nextPollAt = nextPollAt,
    pollIntervalMinutes = pollIntervalMinutes,
    detailFetchedAt = fetchedAt,
)

internal fun PodcastEntity.toSummary() = PodcastSummary(
    id = id,
    libraryId = libraryId,
    title = title,
    author = author,
    coverHash = coverHash,
    storageMode = storageMode,
    episodeCount = episodeCount,
    unplayedCount = unplayedCount,
    latestEpisodeAt = latestEpisodeAt,
    followed = followed,
    feedStatus = feedStatus,
    lastPolledAt = lastPolledAt,
    addedAt = addedAt,
)

internal fun PodcastEntity.toDetail() = PodcastDetail(
    id = id,
    libraryId = libraryId,
    title = title,
    author = author,
    coverHash = coverHash,
    storageMode = storageMode,
    episodeCount = episodeCount,
    unplayedCount = unplayedCount,
    latestEpisodeAt = latestEpisodeAt,
    followed = followed,
    feedStatus = feedStatus,
    lastPolledAt = lastPolledAt,
    addedAt = addedAt,
    description = description,
    siteUrl = siteUrl,
    language = language,
    explicit = explicit ?: false,
    retention = Retention(retentionKind ?: "all", retentionValue),
    keepVideo = keepVideo ?: false,
    canManage = canManage ?: false,
    canDownload = canDownload ?: false,
    preservedCount = preservedCount ?: 0,
    storageFullCount = storageFullCount,
    feedUrl = feedUrl,
    lastError = lastError,
    consecutiveFailures = consecutiveFailures,
    nextPollAt = nextPollAt,
    pollIntervalMinutes = pollIntervalMinutes,
)

/** Episode id to copy state, for the episodes the server sent one for. */
internal fun List<EpisodeSummary>.preserveStates(): Map<String, String> =
    mapNotNull { e -> e.preserveState?.let { e.id to it } }.toMap()

internal fun EpisodeSummary.toRow() = EpisodeSummaryRow(
    id = id,
    podcastId = podcastId,
    podcastTitle = podcastTitle,
    libraryId = libraryId,
    title = title,
    pubDate = pubDate,
    durationMs = durationMs,
    mediaKind = mediaKind,
    season = season,
    number = number,
    type = type,
    explicit = explicit,
    preserved = preserved,
    pinned = pinned,
    canDownload = canDownload,
    coverHash = coverHash,
)

internal fun EpisodeDetail.toEntity(fetchedAt: Long) = EpisodeEntity(
    id = id,
    podcastId = podcastId,
    podcastTitle = podcastTitle,
    libraryId = libraryId,
    title = title,
    pubDate = pubDate,
    durationMs = durationMs,
    mediaKind = mediaKind,
    season = season,
    number = number,
    type = type,
    explicit = explicit,
    preserved = preserved,
    pinned = pinned,
    canDownload = canDownload,
    coverHash = coverHash,
    description = description,
    enclosureSize = enclosureSize,
    preserveState = preserveState,
    canPin = canPin,
    detailFetchedAt = fetchedAt,
)

internal fun EpisodeWithProgress.toSummary() = EpisodeSummary(
    id = episode.id,
    podcastId = episode.podcastId,
    podcastTitle = episode.podcastTitle,
    libraryId = episode.libraryId,
    title = episode.title,
    pubDate = episode.pubDate,
    durationMs = episode.durationMs,
    mediaKind = episode.mediaKind,
    season = episode.season,
    number = episode.number,
    type = episode.type,
    explicit = episode.explicit,
    preserved = episode.preserved,
    pinned = episode.pinned,
    canDownload = episode.canDownload,
    coverHash = episode.coverHash,
    progress = progress?.toEpisodeProgress(),
    preserveState = episode.preserveState,
)

internal fun EpisodeWithProgress.toDetail() = EpisodeDetail(
    id = episode.id,
    podcastId = episode.podcastId,
    podcastTitle = episode.podcastTitle,
    libraryId = episode.libraryId,
    title = episode.title,
    pubDate = episode.pubDate,
    durationMs = episode.durationMs,
    mediaKind = episode.mediaKind,
    season = episode.season,
    number = episode.number,
    type = episode.type,
    explicit = episode.explicit,
    preserved = episode.preserved,
    pinned = episode.pinned,
    canDownload = episode.canDownload,
    coverHash = episode.coverHash,
    progress = progress?.toEpisodeProgress(),
    description = episode.description,
    enclosureSize = episode.enclosureSize,
    preserveState = episode.preserveState ?: "none",
    canPin = episode.canPin ?: false,
)
