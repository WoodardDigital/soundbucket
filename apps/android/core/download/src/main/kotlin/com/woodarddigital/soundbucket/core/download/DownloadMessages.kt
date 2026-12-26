package com.woodarddigital.soundbucket.core.download

/** The sentences a failed download shows. They follow the web app's wording (docs/android/FEATURE-INVENTORY.md 3.2). */
object DownloadMessages {
    const val NO_SPACE = "Not enough space"
    const val FORBIDDEN = "Downloads aren't allowed here"
    const val GONE = "This is no longer on the server"
    const val STALE = "This changed on the server. Update the download."
    const val SIGN_IN = "Sign in again to continue"
    const val FAILED = "Download failed, tap to retry"
    const val UNSUPPORTED = "Audio can't be extracted. Stream it instead."
    const val NOT_READY = "Audio isn't ready yet, try again"
    const val BUSY = "Server busy"
    const val OVER_CAP = "That would go over your storage limit"
    const val SPACE_UNKNOWN = "Can't check the free space on this phone, so large downloads are paused. Try a smaller one, or try again later."

    fun of(code: String?): String = when (code) {
        "no_space" -> NO_SPACE
        "storage_cap" -> OVER_CAP
        "download_forbidden", "forbidden" -> FORBIDDEN
        "gone", "not_found" -> GONE
        "stale_item" -> STALE
        "unauthorized" -> SIGN_IN
        UNSUPPORTED_AUDIO_CODEC -> UNSUPPORTED
        "audio_not_ready" -> NOT_READY
        "extract_failed" -> "Couldn't extract the audio. Try again."
        "too_many_downloads" -> BUSY
        "youtube_downloading" -> "Downloading… try again in a moment"
        "youtube_not_downloaded" -> "Not downloaded yet"
        "youtube_failed" -> "Download failed"
        "youtube_not_ready" -> "Not downloaded yet"
        "missing" -> "The file is missing from this phone. Download it again."
        else -> FAILED
    }

    /** A failure with no use in tapping Retry. */
    fun retryable(code: String?): Boolean = code != UNSUPPORTED_AUDIO_CODEC && code != "gone" && code != "not_found"
}
