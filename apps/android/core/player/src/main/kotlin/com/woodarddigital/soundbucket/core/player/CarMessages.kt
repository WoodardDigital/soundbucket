package com.woodarddigital.soundbucket.core.player

import androidx.media3.common.util.UnstableApi
import androidx.media3.session.SessionError

/** Sentences a head unit can show, and the error code each goes with. The car has no Retry button and no way to type, so they say what to do on the phone. */
@UnstableApi
object CarMessages {
    const val SIGN_IN = "Sign in to SoundBucket on your phone"
    const val NOT_DOWNLOADED = "No connection. This item is not downloaded."
    const val NOTHING_TO_PLAY = "Nothing to play yet. Open SoundBucket on your phone to load your library."
    const val RADIO_OFFLINE = "Couldn't start radio. Check your phone's connection."
    const val NOT_FOUND = "Nothing in your library matches that."
    const val CANT_START = "Couldn't start playback. Try again, or open SoundBucket on your phone."

    /** The app's own errors worth saying to a car. Anything else (such as "Downloading…" while a video is prepared) is not an error there. */
    fun isCarError(appMessage: String): Boolean =
        appMessage in setOf(RecoveryPolicy.NO_CONNECTION, RecoveryPolicy.CHECK_CONNECTION, RecoveryPolicy.BAD_DOWNLOAD, RecoveryPolicy.GONE)

    /** The app's own error sentence as the car should read it: the same fact without "Tap Retry". */
    fun forPlayback(appMessage: String): String = when (appMessage) {
        RecoveryPolicy.NO_CONNECTION -> "No connection. Playback stops until you're back online."
        RecoveryPolicy.CHECK_CONNECTION -> "Can't play. Check your phone's connection."
        RecoveryPolicy.BAD_DOWNLOAD -> "Can't play this download. Remove it and download again on your phone."
        else -> appMessage
    }

    /** The session error code that fits [appMessage]: a connection problem is an IO error, anything else unknown. */
    fun codeFor(appMessage: String): Int = when (appMessage) {
        RecoveryPolicy.NO_CONNECTION, RecoveryPolicy.CHECK_CONNECTION, NOT_DOWNLOADED, RADIO_OFFLINE -> SessionError.ERROR_IO
        SIGN_IN -> SessionError.ERROR_SESSION_AUTHENTICATION_EXPIRED
        else -> SessionError.ERROR_UNKNOWN
    }
}
