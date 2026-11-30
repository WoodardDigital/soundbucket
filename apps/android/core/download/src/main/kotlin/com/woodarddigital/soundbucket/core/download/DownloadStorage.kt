package com.woodarddigital.soundbucket.core.download

import android.content.Context
import android.os.StatFs
import java.io.File

/** Free space on the volume that holds [dir]. A seam so tests can say "the disk is full". */
fun interface FreeSpace {
    fun freeBytes(dir: File): Long
}

object StatFsFreeSpace : FreeSpace {
    override fun freeBytes(dir: File): Long {
        dir.mkdirs()
        return runCatching { StatFs(dir.path).availableBytes }.getOrDefault(Long.MAX_VALUE)
    }
}

/** Why a download or an auto-download cannot start. */
enum class NoRoomReason { CAP, DISK }

/**
 * The storage rules, as pure arithmetic. [capBytes] 0 means no cap. [pendingBytes] is what queued files still have to
 * write: it counts as already spoken for, so two downloads started back to back cannot both squeeze under the cap.
 */
object StoragePolicy {
    /** Space the phone keeps for itself when downloading. */
    const val DISK_RESERVE_BYTES = 100L * 1024 * 1024

    fun check(needBytes: Long, usedBytes: Long, pendingBytes: Long, capBytes: Long, freeBytes: Long): NoRoomReason? = when {
        capBytes > 0 && usedBytes + pendingBytes + needBytes > capBytes -> NoRoomReason.CAP
        needBytes > 0 && freeBytes - DISK_RESERVE_BYTES < needBytes -> NoRoomReason.DISK
        else -> null
    }

    /** What an auto-download may still add: the room under the cap, [Long.MAX_VALUE] with no cap. */
    fun budget(usedBytes: Long, pendingBytes: Long, capBytes: Long): Long =
        if (capBytes <= 0) Long.MAX_VALUE else (capBytes - usedBytes - pendingBytes).coerceAtLeast(0)
}

/**
 * Where downloaded files live: `<root>/books/<itemId>/<fileId>`, `<root>/tracks/<trackId>`, `<root>/episodes/<episodeId>`
 * with `.part` beside a file that is still arriving. [root] is the app's own folder (`filesDir/media`), or its external
 * twin when the user picked that. The path of every file is stored with its record, so moving the setting later
 * strands nothing.
 */
class DownloadStorage(
    private val internalRoot: File,
    private val externalRoot: () -> File?,
    private val settings: DownloadSettings,
    private val sdkInt: Int = android.os.Build.VERSION.SDK_INT,
    private val space: FreeSpace = StatFsFreeSpace,
) {
    constructor(context: Context, settings: DownloadSettings) : this(
        File(context.filesDir, "media"),
        { context.getExternalFilesDir(null)?.let { File(it, "media") } },
        settings,
    )

    /** The folder new files go to right now. */
    suspend fun root(): File {
        val wantsExternal = settings.current().externalStorage
        return (if (wantsExternal) usableExternalRoot() else null) ?: internalRoot
    }

    suspend fun pathFor(kind: String, ownerId: String, fileId: String?): File {
        val root = root()
        return when (kind) {
            "book" -> File(File(File(root, "books"), safe(ownerId)), safe(fileId ?: "file"))
            "track" -> File(File(root, "tracks"), safe(ownerId))
            else -> File(File(root, "episodes"), safe(ownerId))
        }
    }

    suspend fun freeBytes(): Long = space.freeBytes(root())

    /**
     * External storage is offered only from API 30. On API 28 and 29 the app's folder on shared storage can be read by other
     * apps holding READ_EXTERNAL_STORAGE, which would expose downloaded audio. Below 30 a saved "external" choice is ignored.
     */
    private fun usableExternalRoot(): File? = if (sdkInt >= EXTERNAL_MIN_SDK) externalRoot() else null

    /** Is there an app folder on external storage (an SD card or a second volume) that the setting may use? */
    fun externalAvailable(): Boolean = usableExternalRoot() != null

    /** Every media folder (internal and, when present, external), for the orphan sweep. */
    fun roots(): List<File> = listOfNotNull(internalRoot, externalRoot()).distinct()

    private fun safe(part: String) = part.replace(Regex("[^A-Za-z0-9._-]"), "_")

    companion object {
        const val EXTERNAL_MIN_SDK = 30

        fun partOf(file: File) = File(file.path + ".part")
    }
}
