package com.woodarddigital.soundbucket.core.download

import com.woodarddigital.soundbucket.core.database.dao.DownloadDao
import com.woodarddigital.soundbucket.core.database.entity.DownloadFileEntity
import java.io.File
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking

/**
 * Which files are on this phone. The player asks from the main thread (to pick a wake mode) and from ExoPlayer's loader
 * thread (to open a file), and Room refuses main-thread queries, so the lookups read an in-memory map of finished files.
 * The first use loads it once (one small query on an IO thread) and a Room flow keeps it current after that. A file counts
 * only when its record is `done` and the file is really there.
 */
@Singleton
class DownloadedFiles @Inject constructor(private val dao: DownloadDao) {
    @Volatile private var paths: Map<String, String>? = null
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    fun track(trackId: String): File? = find(DownloadFileEntity.trackKey(trackId))

    fun bookFile(itemId: String, fileId: String): File? = find(DownloadFileEntity.bookKey(itemId, fileId))

    fun episode(episodeId: String): File? = find(DownloadFileEntity.episodeKey(episodeId))

    /** How many finished files the map holds right now (0 when it was never loaded). For tests. */
    internal fun knownCount(): Int = paths?.size ?: 0

    /** Forgets every file (sign-out). The Room flow refills the map if anything is recorded again. */
    fun clear() {
        paths = paths?.let { emptyMap() }
    }

    private fun find(key: String): File? = snapshot()[key]?.let(::File)?.takeIf { it.isFile }

    private fun snapshot(): Map<String, String> = paths ?: synchronized(this) {
        paths ?: runBlocking(Dispatchers.IO) { dao.donePaths().associate { it.fileKey to it.path } }.also {
            paths = it
            scope.launch { dao.observeDonePaths().collect { rows -> paths = rows.associate { r -> r.fileKey to r.path } } }
        }
    }
}
