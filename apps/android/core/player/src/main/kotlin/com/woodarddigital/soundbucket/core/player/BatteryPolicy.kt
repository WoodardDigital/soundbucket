package com.woodarddigital.soundbucket.core.player

import androidx.media3.common.C
import androidx.media3.common.TrackSelectionParameters.AudioOffloadPreferences
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.LoadControl

/**
 * The battery choices, in one place so they can be read and tested.
 *
 * Audio offload: on only while the screen is off and the speed is 1x. Offload lets the DSP decode while the CPU
 * sleeps, but a changed speed needs the software processors (so it is off for any other speed), and with the screen on
 * the CPU is awake anyway. Gapless: music asks for offload only where the device offloads gaplessly
 * (`isGaplessSupportRequired = true`), otherwise ExoPlayer decodes on the CPU and the albums stay gapless; books do not
 * require it, because a book is a few long files and a hair of silence at a file seam costs nothing.
 */
object BatteryPolicy {
    const val MIN_BUFFER_MS = 120_000
    const val MAX_BUFFER_MS = 240_000
    const val BUFFER_FOR_PLAYBACK_MS = 2_500
    const val BUFFER_AFTER_REBUFFER_MS = 5_000

    /**
     * Offload depends only on the speed, never on the screen. Changing the offload mode while playing rebuilds ExoPlayer's
     * audio output; the audio already handed to the DSP is dropped and replayed, which is an audible skip backwards. So the
     * mode only changes when the person changes speed or the kind of thing playing.
     */
    fun offloadEnabled(speed: Float): Boolean = speed == 1f

    @UnstableApi
    fun offloadPreferences(speed: Float, kind: PlayKind?): AudioOffloadPreferences =
        AudioOffloadPreferences.Builder()
            .setAudioOffloadMode(
                if (offloadEnabled(speed)) AudioOffloadPreferences.AUDIO_OFFLOAD_MODE_ENABLED
                else AudioOffloadPreferences.AUDIO_OFFLOAD_MODE_DISABLED,
            )
            .setIsGaplessSupportRequired(kind == PlayKind.Track)
            .setIsSpeedChangeSupportRequired(false)
            .build()

    /** Local files never hold the Wi-Fi radio awake; only streaming does. */
    fun wakeMode(local: Boolean): Int = if (local) C.WAKE_MODE_LOCAL else C.WAKE_MODE_NETWORK

    /**
     * Buffers up to 4 minutes ahead in one burst, then lets the radio idle until the buffer falls under 2 minutes. That
     * is a few network bursts an hour instead of a steady trickle. It also bounds how far past the current track a
     * queue is read, so a proxied (Drive) library keeps at most the next track's connection open.
     */
    @UnstableApi
    fun loadControl(): LoadControl = DefaultLoadControl.Builder()
        .setBufferDurationsMs(MIN_BUFFER_MS, MAX_BUFFER_MS, BUFFER_FOR_PLAYBACK_MS, BUFFER_AFTER_REBUFFER_MS)
        .setPrioritizeTimeOverSizeThresholds(true)
        .build()
}
