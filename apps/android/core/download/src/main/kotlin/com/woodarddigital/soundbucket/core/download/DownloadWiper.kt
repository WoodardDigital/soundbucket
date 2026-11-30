package com.woodarddigital.soundbucket.core.download

import com.woodarddigital.soundbucket.core.data.LocalWiper
import com.woodarddigital.soundbucket.core.database.dao.DownloadDao
import java.io.File
import javax.inject.Inject
import javax.inject.Singleton

/**
 * Sign-out for downloads: cancels the per-file workers and the periodic rule job, deletes every downloaded file and
 * `.part` in both storage locations (and any file a record points to elsewhere), and empties the in-memory file map.
 * The records themselves go with the database wipe. Download settings (Wi-Fi only, cap, location) are device settings
 * and stay.
 */
@Singleton
class DownloadWiper @Inject constructor(
    private val scheduler: DownloadScheduler,
    private val auto: AutoDownloadScheduler,
    private val storage: DownloadStorage,
    private val files: DownloadedFiles,
    private val dao: DownloadDao,
) : LocalWiper {
    override suspend fun wipe() {
        scheduler.cancelAll()
        auto.reconcile(hasRules = false)
        // Records first: a file outside the two roots (an earlier storage setting) is only known from its row.
        val recorded = runCatching { dao.allFilePaths() }.getOrDefault(emptyList())
        storage.roots().forEach { it.deleteRecursively() }
        recorded.forEach { path ->
            val f = File(path)
            f.delete()
            DownloadStorage.partOf(f).delete()
        }
        files.clear()
    }
}
