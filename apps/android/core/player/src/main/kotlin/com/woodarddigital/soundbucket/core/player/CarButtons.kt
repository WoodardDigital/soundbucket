package com.woodarddigital.soundbucket.core.player

import androidx.media3.common.util.UnstableApi
import androidx.media3.session.CommandButton

/** What decides the car's buttons. */
data class CarButtonState(
    val kind: PlayKind?,
    val liked: Boolean = false,
    val shuffle: Boolean = false,
    val repeat: RepeatChoice = RepeatChoice.Off,
    val speed: Float = 1f,
    val skipBackMs: Long = PlayerSettings.DEFAULT_SKIP_BACK_MS,
    val skipForwardMs: Long = PlayerSettings.DEFAULT_SKIP_FORWARD_MS,
)

/**
 * The buttons Android Auto shows beside the transport controls, as custom session commands (see [PlayerCommands.CAR_BACK]).
 * Books, episodes and sermons get back, forward and speed; music gets like, shuffle and repeat. Nothing is loaded: no buttons.
 * Each button reflects the current state (the heart is filled while the song is liked), so the layout is rebuilt when any of it changes.
 */
@UnstableApi
object CarButtons {
    fun layout(s: CarButtonState): List<CommandButton> = when (s.kind) {
        PlayKind.Book, PlayKind.Episode -> listOf(
            button(backIcon(s.skipBackMs), "Back ${seconds(s.skipBackMs)} s", PlayerCommands.CAR_BACK),
            button(forwardIcon(s.skipForwardMs), "Forward ${seconds(s.skipForwardMs)} s", PlayerCommands.CAR_FORWARD),
            button(speedIcon(s.speed), speedLabel(s.speed), PlayerCommands.CAR_SPEED),
        )
        PlayKind.Track -> listOf(
            button(
                if (s.liked) CommandButton.ICON_HEART_FILLED else CommandButton.ICON_HEART_UNFILLED,
                if (s.liked) "Unlike" else "Like", PlayerCommands.CAR_LIKE,
            ),
            button(
                if (s.shuffle) CommandButton.ICON_SHUFFLE_ON else CommandButton.ICON_SHUFFLE_OFF,
                if (s.shuffle) "Shuffle on" else "Shuffle off", PlayerCommands.CAR_SHUFFLE,
            ),
            button(
                when (s.repeat) { RepeatChoice.Off -> CommandButton.ICON_REPEAT_OFF; RepeatChoice.All -> CommandButton.ICON_REPEAT_ALL; RepeatChoice.One -> CommandButton.ICON_REPEAT_ONE },
                when (s.repeat) { RepeatChoice.Off -> "Repeat off"; RepeatChoice.All -> "Repeat all"; RepeatChoice.One -> "Repeat one" }, PlayerCommands.CAR_REPEAT,
            ),
        )
        null -> emptyList()
    }

    /**
     * The one layout the platform session shows. Media3 keeps a single list for it (the notification, the lock screen and the
     * legacy bridge Android Auto reads all use it), so while a car is connected it is the car layout, otherwise the notification's own.
     */
    fun <T> platformLayout(carConnected: Boolean, car: List<T>, notification: List<T>): List<T> = if (carConnected) car else notification

    /**
     * The speeds the car's button steps through. A car shows only the icon, never the label, and Media3 draws seven of them,
     * so the car uses the steps whose icon reads right (0.75 shows 0.8, 1.25 shows 1.2, 1.75 shows 1.8) and leaves out the
     * app's 1.1, 2.5 and 3, which would show as 1.2 and 2.
     */
    val SPEEDS = listOf(0.75f, 1f, 1.25f, 1.5f, 1.75f, 2f)

    /** The next car speed above [current] (the one after the last wraps to the slowest). */
    fun nextSpeed(current: Float): Float = SPEEDS.firstOrNull { it > current + SPEED_EPSILON } ?: SPEEDS.first()

    fun speedLabel(v: Float): String = (if (v % 1f == 0f) v.toInt().toString() else v.toString().trimEnd('0')) + "x"

    private const val SPEED_EPSILON = 0.001f

    private fun seconds(ms: Long) = ms / 1000

    private fun backIcon(ms: Long) = when (ms) {
        5_000L -> CommandButton.ICON_SKIP_BACK_5
        10_000L -> CommandButton.ICON_SKIP_BACK_10
        15_000L -> CommandButton.ICON_SKIP_BACK_15
        30_000L -> CommandButton.ICON_SKIP_BACK_30
        else -> CommandButton.ICON_SKIP_BACK
    }

    private fun forwardIcon(ms: Long) = when (ms) {
        5_000L -> CommandButton.ICON_SKIP_FORWARD_5
        10_000L -> CommandButton.ICON_SKIP_FORWARD_10
        15_000L -> CommandButton.ICON_SKIP_FORWARD_15
        30_000L -> CommandButton.ICON_SKIP_FORWARD_30
        else -> CommandButton.ICON_SKIP_FORWARD
    }

    /** The nearest speed icon Media3 has (it draws 0.5, 0.8, 1, 1.2, 1.5, 1.8 and 2), for a speed set on the phone that is not one of [SPEEDS]. */
    private fun speedIcon(v: Float) = when {
        v < 0.65f -> CommandButton.ICON_PLAYBACK_SPEED_0_5
        v < 0.9f -> CommandButton.ICON_PLAYBACK_SPEED_0_8
        v < 1.1f -> CommandButton.ICON_PLAYBACK_SPEED_1_0
        v < 1.35f -> CommandButton.ICON_PLAYBACK_SPEED_1_2
        v < 1.65f -> CommandButton.ICON_PLAYBACK_SPEED_1_5
        v < 1.9f -> CommandButton.ICON_PLAYBACK_SPEED_1_8
        else -> CommandButton.ICON_PLAYBACK_SPEED_2_0
    }

    private fun button(icon: Int, name: String, command: androidx.media3.session.SessionCommand): CommandButton =
        CommandButton.Builder(icon).setSessionCommand(command).setDisplayName(name).setSlots(CommandButton.SLOT_OVERFLOW).build()
}
