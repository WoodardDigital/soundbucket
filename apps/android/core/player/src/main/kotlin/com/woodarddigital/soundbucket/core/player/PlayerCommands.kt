package com.woodarddigital.soundbucket.core.player

import android.os.Bundle
import androidx.media3.session.SessionCommand
import androidx.media3.session.SessionCommands
import com.woodarddigital.soundbucket.core.model.RadioSeed

/**
 * Custom session commands: the things ExoPlayer's own API cannot say. They carry ids only; the service loads
 * everything else from Room or the server. Music queues need no command: they travel as MediaItems.
 */
object PlayerCommands {
    private const val PREFIX = "com.woodarddigital.soundbucket.player."
    val PLAY_BOOK = SessionCommand(PREFIX + "PLAY_BOOK", Bundle.EMPTY)
    val PLAY_EPISODE = SessionCommand(PREFIX + "PLAY_EPISODE", Bundle.EMPTY)
    val SET_SPEED = SessionCommand(PREFIX + "SET_SPEED", Bundle.EMPTY)
    val SET_SLEEP = SessionCommand(PREFIX + "SET_SLEEP", Bundle.EMPTY)
    val START_RADIO = SessionCommand(PREFIX + "START_RADIO", Bundle.EMPTY)
    val STOP_AUTOPLAY = SessionCommand(PREFIX + "STOP_AUTOPLAY", Bundle.EMPTY)
    val RESTORE_LAST = SessionCommand(PREFIX + "RESTORE_LAST", Bundle.EMPTY)

    /** The Skip button (screen, notification, Android Auto) and the Undo after an automatic skip. */
    val SKIP_SEGMENT = SessionCommand(PREFIX + "SKIP_SEGMENT", Bundle.EMPTY)
    val UNDO_SKIP = SessionCommand(PREFIX + "UNDO_SKIP", Bundle.EMPTY)

    /**
     * The car's buttons. Android Auto only turns session-command buttons into custom actions (player-command buttons are
     * dropped), so these say again what the player can already do: back and forward by the skip intervals, the next
     * playback speed, like or unlike the current song, shuffle and repeat. They carry no arguments.
     */
    val CAR_BACK = SessionCommand(PREFIX + "CAR_BACK", Bundle.EMPTY)
    val CAR_FORWARD = SessionCommand(PREFIX + "CAR_FORWARD", Bundle.EMPTY)
    val CAR_SPEED = SessionCommand(PREFIX + "CAR_SPEED", Bundle.EMPTY)
    val CAR_LIKE = SessionCommand(PREFIX + "CAR_LIKE", Bundle.EMPTY)
    val CAR_SHUFFLE = SessionCommand(PREFIX + "CAR_SHUFFLE", Bundle.EMPTY)
    val CAR_REPEAT = SessionCommand(PREFIX + "CAR_REPEAT", Bundle.EMPTY)

    val all: SessionCommands = SessionCommands.Builder()
        .add(PLAY_BOOK).add(PLAY_EPISODE).add(SET_SPEED).add(SET_SLEEP).add(START_RADIO).add(STOP_AUTOPLAY).add(RESTORE_LAST).add(SKIP_SEGMENT).add(UNDO_SKIP)
        .add(CAR_BACK).add(CAR_FORWARD).add(CAR_SPEED).add(CAR_LIKE).add(CAR_SHUFFLE).add(CAR_REPEAT)
        .build()

    private const val ID = "id"
    private const val AUTOPLAY = "autoplay"
    private const val START = "startMs"
    private const val SPEED = "speed"
    private const val MODE = "mode"
    private const val MINUTES = "minutes"
    private const val SEED_TYPE = "seedType"
    private const val SEED_IDS = "seedIds"

    fun play(id: String, autoplay: Boolean, startMs: Long?) = Bundle().apply {
        putString(ID, id)
        putBoolean(AUTOPLAY, autoplay)
        if (startMs != null) putLong(START, startMs)
    }

    fun speed(v: Float) = Bundle().apply { putFloat(SPEED, v) }

    fun sleep(mode: SleepMode) = Bundle().apply {
        when (mode) {
            SleepMode.Off -> putString(MODE, "off")
            is SleepMode.Minutes -> { putString(MODE, "minutes"); putInt(MINUTES, mode.minutes) }
            SleepMode.EndOfChapter -> putString(MODE, "chapter")
        }
    }

    fun radio(seed: RadioSeed) = Bundle().apply {
        putString(SEED_TYPE, seed.type)
        seed.id?.let { putString(ID, it) }
        seed.ids?.let { putStringArray(SEED_IDS, it.toTypedArray()) }
    }

    fun id(b: Bundle): String = b.getString(ID).orEmpty()
    fun autoplay(b: Bundle): Boolean = b.getBoolean(AUTOPLAY, true)
    fun startMs(b: Bundle): Long? = if (b.containsKey(START)) b.getLong(START) else null
    fun speed(b: Bundle): Float = b.getFloat(SPEED, 1f)

    fun sleep(b: Bundle): SleepMode = when (b.getString(MODE)) {
        "minutes" -> SleepMode.Minutes(b.getInt(MINUTES, 15))
        "chapter" -> SleepMode.EndOfChapter
        else -> SleepMode.Off
    }

    fun radio(b: Bundle): RadioSeed = RadioSeed(b.getString(SEED_TYPE).orEmpty(), b.getString(ID), b.getStringArray(SEED_IDS)?.toList())
}
