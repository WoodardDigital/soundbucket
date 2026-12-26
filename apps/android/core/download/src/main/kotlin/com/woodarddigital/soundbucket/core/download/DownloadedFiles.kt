package com.woodarddigital.soundbucket.core.download

import com.woodarddigital.soundbucket.core.database.dao.DownloadDao
import com.woodarddigital.soundbucket.core.database.dao.DonePath
import com.woodarddigital.soundbucket.core.database.entity.DownloadFileEntity
import java.io.File
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext

/**
 * Which files are on this phone. The player asks from the main thread (to pick a wake mode) and from ExoPlayer's loader
 * thread (to open a file), and Room refuses main-thread queries, so the lookups read an in-memory map of finished files.
 * The player service calls [warm] on an IO thread when it starts, so the main thread normally never waits; a lookup
 * before that loads the map itself (one small query on an IO thread). A Room flow keeps it current after that. A file
 * counts only when its record is `done` and the file is really there; that is checked when the map is built (off the main
 * thread), and the data source checks the file again before opening it.
 */
@Singleton
class DownloadedFiles @Inject constructor(private val dao: DownloadDao) {
    @Volatile private var paths: Map<String, File>? = null
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    fun track(trackId: String): File? = find(DownloadFileEntity.trackKey(trackId))

    fun bookFile(itemId: String, fileId: String): File? = find(DownloadFileEntity.bookKey(itemId, fileId))

    fun episode(episodeId: String): File? = find(DownloadFileEntity.episodeKey(episodeId))

    /** Loads the map on an IO thread ahead of the first lookup. Cheap once loaded. */
    suspend fun warm() {
        if (paths == null) withContext(Dispatchers.IO) { snapshot() }
    }

    /** How many finished files the map holds right now (0 when it was never loaded). For tests. */
    internal fun knownCount(): Int = paths?.size ?: 0

    /** Forgets every file (sign-out). The Room flow refills the map if anything is recorded again. */
    fun clear() {
        paths = paths?.let { emptyMap() }
    }

    /**
     * The map is rebuilt only when the rows change, so a card pulled out or a file deleted outside the app still shows
     * in it. One `stat` per lookup catches that; the lookups come from the player, never from list rendering.
     */
    private fun find(key: String): File? = snapshot()[key]?.takeIf { it.isFile }

    /** Stops watching the database (tests, before the database is closed). */
    internal fun close() {
        scope.cancel()
    }

    private fun snapshot(): Map<String, File> = paths ?: synchronized(this) {
        paths ?: runBlocking(Dispatchers.IO) { existing(dao.donePaths()) }.also {
            paths = it
            scope.launch { dao.observeDonePaths().catch { }.collect { rows -> paths = existing(rows) } }
        }
    }

    private fun existing(rows: List<DonePath>): Map<String, File> =
        rows.mapNotNull { r -> File(r.path).takeIf { it.isFile }?.let { r.fileKey to it } }.toMap()
}
