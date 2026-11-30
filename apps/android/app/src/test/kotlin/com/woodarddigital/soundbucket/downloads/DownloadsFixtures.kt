package com.woodarddigital.soundbucket.downloads

import com.woodarddigital.soundbucket.core.database.entity.AutoRuleEntity
import com.woodarddigital.soundbucket.core.database.entity.AutoRuleKind
import com.woodarddigital.soundbucket.core.download.DlPhase
import com.woodarddigital.soundbucket.core.download.DownloadStatus
import com.woodarddigital.soundbucket.core.download.RemoveFinished
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow

/** A [DownloadUi] that serves set statuses and records what the screen asked for. */
class FakeDownloadUi : DownloadUi {
    val statuses = mutableMapOf<String, MutableStateFlow<DownloadStatus>>()
    val rules = mutableMapOf<String, MutableStateFlow<AutoRuleEntity?>>()
    val calls = mutableListOf<String>()
    val setRules = mutableListOf<AutoRuleEntity>()

    fun set(kind: String, id: String, status: DownloadStatus) {
        statuses.getOrPut("$kind:$id") { MutableStateFlow(DownloadStatus.None) }.value = status
    }

    fun setRule(id: String, rule: AutoRuleEntity?) {
        rules.getOrPut(id) { MutableStateFlow(null) }.value = rule
    }

    override fun status(kind: String, targetId: String): Flow<DownloadStatus> =
        statuses.getOrPut("$kind:$targetId") { MutableStateFlow(DownloadStatus.None) }

    override fun rule(ruleId: String): Flow<AutoRuleEntity?> = rules.getOrPut(ruleId) { MutableStateFlow(null) }

    override fun start(kind: String, targetId: String) { calls += "start:$kind:$targetId" }
    override fun cancel(kind: String, targetId: String) { calls += "cancel:$kind:$targetId" }
    override fun retry(kind: String, targetId: String) { calls += "retry:$kind:$targetId" }
    override fun remove(kind: String, targetId: String) { calls += "remove:$kind:$targetId" }
    override fun update(kind: String, targetId: String) { calls += "update:$kind:$targetId" }
    override fun setRule(rule: AutoRuleEntity) { setRules += rule; calls += "setRule:${rule.id}:${rule.keepCount}:${rule.deletePlayedDays}" }
    override fun clearRule(ruleId: String) { calls += "clearRule:$ruleId" }
}

object DlFixtures {
    const val GB = 1_000_000_000L
    const val MB = 1_000_000L

    val none = DownloadStatus.None
    val queued = DownloadStatus(DlPhase.Queued, 0, 480 * MB, 0, 3)
    val downloading = DownloadStatus(DlPhase.Downloading, 190 * MB, 480 * MB, 1, 3)
    val complete = DownloadStatus(DlPhase.Complete, 480 * MB, 480 * MB, 3, 3)
    val error = DownloadStatus(DlPhase.Error, 50 * MB, 480 * MB, 1, 3, error = "Not enough space")
    val forbidden = error.copy(error = "Downloads aren't allowed here", retryable = true)
    val unsupported = DownloadStatus(DlPhase.Error, 0, 40 * MB, 0, 1, error = "Audio can't be extracted. Stream it instead.", retryable = false)
    val stale = complete.copy(stale = true)
    val gone = complete.copy(gone = true)
    val skipped = complete.copy(skipped = 4)
    val paused = DownloadStatus(DlPhase.Paused, 120 * MB, 480 * MB, 1, 3)

    private fun row(id: String, kind: String, title: String, subtitle: String?, status: DownloadStatus, auto: Boolean = false, podcastId: String? = null) =
        DownloadRow(id, kind, id.substringAfter(':'), title, subtitle, null, status, auto, podcastId)

    val sampleState = DownloadsUiState(
        usedBytes = 2_100 * MB,
        capBytes = 5 * GB,
        freeBytes = 38 * GB,
        active = listOf(
            row("book:b9", "book", "Dracula", "Bram Stoker", downloading),
            row("album:a9", "album", "Goldberg Variations", "Bach", error),
            row("episode:e9", "episode", "How bridges fail", "Load Path", unsupported, podcastId = "p2"),
        ),
        books = listOf(
            row("book:b1", "book", "Pride and Prejudice", "Jane Austen", DownloadStatus(DlPhase.Complete, 482 * MB, 482 * MB, 12, 12)),
            row("book:b2", "book", "Moby-Dick", "Herman Melville", gone.copy(totalBytes = 910 * MB)),
        ),
        albums = listOf(
            row("album:a1", "album", "Nocturnes", "Chopin", DownloadStatus(DlPhase.Complete, 96 * MB, 96 * MB, 21, 21)),
            row("album:a2", "album", "Kind of Blue", "Miles Davis", stale.copy(totalBytes = 78 * MB, fileCount = 5)),
        ),
        playlists = listOf(
            row("liked", "liked", "Liked Songs", "142 songs", DownloadStatus(DlPhase.Complete, 640 * MB, 640 * MB, 142, 142), auto = true),
            row("playlist:p1", "playlist", "Road trip", "40 songs", skipped.copy(totalBytes = 210 * MB, fileCount = 36)),
        ),
        episodes = listOf(
            row("episode:e1", "episode", "Ep. 215: The lighthouse keepers", "Field Notes", DownloadStatus(DlPhase.Complete, 44 * MB, 44 * MB, 1, 1), auto = true, podcastId = "p1"),
        ),
        rules = listOf(
            AutoRuleEntity("podcast:p1", AutoRuleKind.PODCAST, "p1", "Field Notes", 3, 7, 1),
            AutoRuleEntity("liked", AutoRuleKind.LIKED, "liked", "Liked Songs", 0, null, 1),
            AutoRuleEntity("playlist:p1", AutoRuleKind.PLAYLIST, "p1", "Road trip", 0, null, 1),
        ),
        removeFinished = RemoveFinished.WEEK,
    )

    val emptyState = DownloadsUiState(usedBytes = 0, capBytes = 0, freeBytes = 38 * GB)
}
