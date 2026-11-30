package com.woodarddigital.soundbucket.core.player

import com.woodarddigital.soundbucket.core.model.Chapter
import com.woodarddigital.soundbucket.core.model.ItemDetail

/** One audio file of a book. [offsetMs] is where it starts on the whole-book timeline. */
data class TimelineFile(val fileId: String, val offsetMs: Long, val durationMs: Long)

/** What the scrubber and the lock screen show: a chapter, or the whole book when it has none. */
data class ChapterScope(
    /** 1-based, or 0 when the book has no chapters. */
    val number: Int,
    val title: String,
    val startMs: Long,
    val endMs: Long,
    val positionMs: Long,
) {
    val durationMs: Long get() = (endMs - startMs).coerceAtLeast(0)
    val remainingMs: Long get() = (durationMs - positionMs).coerceAtLeast(0)
}

/**
 * The math of a book as one timeline (the web's `position.ts`). Files play back to back through one
 * ConcatenatingMediaSource2 window, so the player already reports a whole-book position; this class maps between that
 * and the files, and finds chapters.
 */
class BookTimeline(files: List<TimelineFile>, chapters: List<Chapter>, durationMs: Long = 0) {
    val files: List<TimelineFile> = files.sortedBy { it.offsetMs }
    val chapters: List<Chapter> = chapters.sortedBy { it.startMs }
    val durationMs: Long = if (durationMs > 0) durationMs else this.files.lastOrNull()?.let { it.offsetMs + it.durationMs } ?: 0

    /** The file at [bookMs] and the position inside it. The last file takes everything past its start. */
    fun locate(bookMs: Long): Pair<Int, Long> {
        if (files.isEmpty()) return 0 to 0
        val i = files.indexOfLast { it.offsetMs <= bookMs }.coerceAtLeast(0)
        return i to (bookMs - files[i].offsetMs).coerceAtLeast(0)
    }

    fun bookPosition(fileIndex: Int, positionInFileMs: Long): Long =
        (files.getOrNull(fileIndex)?.offsetMs ?: 0) + positionInFileMs

    /** Index of the last chapter that starts at or before [positionMs] (0 before the first, -1 with no chapters). */
    fun chapterIndexAt(positionMs: Long): Int {
        if (chapters.isEmpty()) return -1
        return chapters.indexOfLast { it.startMs <= positionMs }.coerceAtLeast(0)
    }

    fun scopeAt(positionMs: Long): ChapterScope {
        val i = chapterIndexAt(positionMs)
        if (i < 0) return ChapterScope(0, "", 0, durationMs, positionMs.coerceIn(0, durationMs.coerceAtLeast(0)))
        val c = chapters[i]
        val end = if (c.endMs > c.startMs) c.endMs else chapters.getOrNull(i + 1)?.startMs ?: durationMs
        return ChapterScope(i + 1, c.title, c.startMs, end, (positionMs - c.startMs).coerceIn(0, (end - c.startMs).coerceAtLeast(0)))
    }

    /** Previous chapter: more than 3 s into one (or in the first) restarts it, else the previous one's start. */
    fun previousChapterTarget(positionMs: Long): Long {
        val i = chapterIndexAt(positionMs)
        if (i <= 0) return chapters.firstOrNull()?.startMs ?: 0
        return if (positionMs - chapters[i].startMs > RESTART_THRESHOLD_MS) chapters[i].startMs else chapters[i - 1].startMs
    }

    /** Start of the next chapter, or null on the last (the web does nothing there). */
    fun nextChapterTarget(positionMs: Long): Long? {
        val i = chapterIndexAt(positionMs)
        if (i < 0) return null
        return chapters.getOrNull(i + 1)?.startMs
    }

    /** End of the chapter at [positionMs], for the sleep timer. Null when the book has no chapters. */
    fun chapterEndAt(positionMs: Long): Long? = if (chapters.isEmpty()) null else scopeAt(positionMs).endMs

    companion object {
        const val RESTART_THRESHOLD_MS = 3_000L

        /** Within this of the end counts as finished (the web's 30 s). */
        const val FINISH_WINDOW_MS = 30_000L

        fun isFinished(positionMs: Long, durationMs: Long): Boolean = durationMs > 0 && durationMs - positionMs <= FINISH_WINDOW_MS

        fun of(detail: ItemDetail): BookTimeline {
            // Concatenated files play back to back, so offsets follow from the durations whatever the server said.
            var offset = 0L
            val files = detail.files.sortedBy { it.idx }.map { f ->
                TimelineFile(f.id, offset, f.durationMs).also { offset += f.durationMs }
            }
            return BookTimeline(files, detail.chapters, offset.takeIf { it > 0 } ?: detail.durationMs)
        }
    }
}
