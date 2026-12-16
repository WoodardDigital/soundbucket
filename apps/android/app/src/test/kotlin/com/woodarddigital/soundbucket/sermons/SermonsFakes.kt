package com.woodarddigital.soundbucket.sermons

import com.woodarddigital.soundbucket.core.data.PageInfo
import com.woodarddigital.soundbucket.core.data.RefreshResult
import com.woodarddigital.soundbucket.core.data.SermonDetailData
import com.woodarddigital.soundbucket.core.data.SermonListQuery
import com.woodarddigital.soundbucket.core.data.SermonsRepository
import com.woodarddigital.soundbucket.core.model.PersonRef
import com.woodarddigital.soundbucket.core.model.SermonDetail
import com.woodarddigital.soundbucket.core.model.SermonFacets
import com.woodarddigital.soundbucket.core.model.SermonProgress
import com.woodarddigital.soundbucket.core.model.SermonSeriesRef
import com.woodarddigital.soundbucket.core.model.SermonSummary
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.map

class FakeSermonsRepository : SermonsRepository {
    val list = MutableStateFlow<List<SermonSummary>>(emptyList())
    val paging = MutableStateFlow(PageInfo(total = null, loaded = 0))
    val facets = MutableStateFlow(SermonFacets())
    var listResult: RefreshResult = RefreshResult.Ok()
    val listRefreshes = mutableListOf<Pair<SermonListQuery, Boolean>>()
    val loadMores = mutableListOf<SermonListQuery>()
    val observedQueries = mutableListOf<SermonListQuery>()
    val facetScopes = mutableListOf<String?>()

    val detail = MutableStateFlow<SermonDetailData?>(null)
    var detailResult: RefreshResult = RefreshResult.Ok()
    val detailRefreshes = mutableListOf<Pair<String, Boolean>>()

    var playedResult: RefreshResult = RefreshResult.Ok()
    val playedCalls = mutableListOf<Pair<String, Boolean>>()
    val known = mutableSetOf<String>()

    override fun observeList(query: SermonListQuery): Flow<List<SermonSummary>> {
        observedQueries += query
        return list
    }

    override fun observePaging(query: SermonListQuery): Flow<PageInfo> = paging

    override fun observeFacets(preacherId: String?): Flow<SermonFacets> {
        facetScopes += preacherId
        return facets
    }

    override suspend fun refreshList(query: SermonListQuery, force: Boolean): RefreshResult {
        listRefreshes += query to force
        return listResult
    }

    override suspend fun loadMore(query: SermonListQuery): RefreshResult {
        loadMores += query
        return RefreshResult.Ok()
    }

    override fun observeDetail(id: String): Flow<SermonDetailData?> = detail.map { d -> d?.takeIf { it.sermon.id == id } }

    override suspend fun refreshDetail(id: String, force: Boolean): RefreshResult {
        detailRefreshes += id to force
        return detailResult
    }

    override suspend fun isSermon(id: String): Boolean = id in known

    override suspend fun setPlayed(id: String, played: Boolean): RefreshResult {
        playedCalls += id to played
        return playedResult
    }
}

fun sermon(
    id: String,
    title: String = "Sermon $id",
    preacher: String? = "Pastor Example",
    series: SermonSeriesRef? = null,
    preachedOn: String? = "1985-03-10",
    durationMs: Long? = 2_520_000,
    progress: SermonProgress? = null,
) = SermonSummary(
    id = id,
    libraryId = "lib-sermons",
    title = title,
    preacher = preacher?.let { PersonRef(it.lowercase().replace(' ', '-'), it) },
    series = series,
    preachedOn = preachedOn,
    durationMs = durationMs,
    progress = progress,
    addedAt = 1_700_000_000_000,
)

fun sermonDetail(s: SermonSummary, canDownload: Boolean = true, hasDetail: Boolean = true) = SermonDetailData(
    SermonDetail(
        s.id, s.libraryId, s.title, s.preacher, s.series, s.preachedOn, s.durationMs, s.coverUrl, s.progress, s.addedAt,
        canDownload = canDownload,
    ),
    hasDetail = hasDetail,
    sizeBytes = 25_000_000,
)

fun sermonProgress(positionMs: Long, durationMs: Long = 2_520_000, played: Boolean = false) =
    SermonProgress(positionMs, durationMs, played, updatedAt = 1_700_000_000_000)
