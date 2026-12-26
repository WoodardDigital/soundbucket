package com.woodarddigital.soundbucket.core.player

import androidx.media3.common.util.UnstableApi
import androidx.media3.session.CommandButton
import androidx.media3.session.SessionError
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@UnstableApi
@RunWith(RobolectricTestRunner::class)
class CarButtonsTest {
    private fun actions(s: CarButtonState) = CarButtons.layout(s).map { it.sessionCommand!!.customAction.substringAfterLast('.') }

    @Test fun booksEpisodesAndSermonsGetBackForwardAndSpeed() {
        for (kind in listOf(PlayKind.Book, PlayKind.Episode)) {
            assertEquals(listOf("CAR_BACK", "CAR_FORWARD", "CAR_SPEED"), actions(CarButtonState(kind)))
        }
        val names = CarButtons.layout(CarButtonState(PlayKind.Book, speed = 1.5f)).map { it.displayName.toString() }
        assertEquals(listOf("Back 15 s", "Forward 30 s", "1.5x"), names)
    }

    @Test fun theIntervalsAreTheAppsOwn() {
        val b = CarButtons.layout(CarButtonState(PlayKind.Book, skipBackMs = 10_000, skipForwardMs = 60_000))
        assertEquals("Back 10 s", b[0].displayName.toString())
        assertEquals("Forward 60 s", b[1].displayName.toString())
        assertEquals(CommandButton.ICON_SKIP_BACK_10, b[0].icon)
        assertEquals(CommandButton.ICON_SKIP_FORWARD, b[1].icon)
    }

    @Test fun musicGetsLikeShuffleAndRepeatThatReflectTheirState() {
        assertEquals(listOf("CAR_LIKE", "CAR_SHUFFLE", "CAR_REPEAT"), actions(CarButtonState(PlayKind.Track)))
        val off = CarButtons.layout(CarButtonState(PlayKind.Track))
        assertEquals(CommandButton.ICON_HEART_UNFILLED, off[0].icon)
        assertEquals(CommandButton.ICON_SHUFFLE_OFF, off[1].icon)
        assertEquals(CommandButton.ICON_REPEAT_OFF, off[2].icon)
        val on = CarButtons.layout(CarButtonState(PlayKind.Track, liked = true, shuffle = true, repeat = RepeatChoice.One))
        assertEquals(CommandButton.ICON_HEART_FILLED, on[0].icon)
        assertEquals("Unlike", on[0].displayName.toString())
        assertEquals(CommandButton.ICON_SHUFFLE_ON, on[1].icon)
        assertEquals(CommandButton.ICON_REPEAT_ONE, on[2].icon)
        assertEquals(CommandButton.ICON_REPEAT_ALL, CarButtons.layout(CarButtonState(PlayKind.Track, repeat = RepeatChoice.All))[2].icon)
    }

    @Test fun nothingLoadedHasNoButtons() {
        assertTrue(CarButtons.layout(CarButtonState(null)).isEmpty())
    }

    @Test fun everyCarButtonIsACustomSessionCommandTheAppAllows() {
        val allowed = PlayerCommands.all.commands.map { it.customAction }.toSet()
        val all = CarButtons.layout(CarButtonState(PlayKind.Book)) + CarButtons.layout(CarButtonState(PlayKind.Track))
        assertTrue(all.all { it.sessionCommand != null && it.sessionCommand!!.customAction in allowed })
    }

    @Test fun speedStepsThroughTheAppsOwnListAndWraps() {
        // the car steps only through speeds whose icon reads right, so 1 goes to 1.25 and not to the app's 1.1
        assertEquals(1.25f, CarButtons.nextSpeed(1f))
        assertEquals(1.25f, CarButtons.nextSpeed(1.1f))
        assertEquals(2f, CarButtons.nextSpeed(1.75f))
        assertEquals(0.75f, CarButtons.nextSpeed(2f))
        // a speed set on the phone above the car's fastest wraps to the slowest
        assertEquals(0.75f, CarButtons.nextSpeed(3f))
        assertTrue(PlayerSettings.SPEEDS.containsAll(CarButtons.SPEEDS))
        // a speed between steps goes to the next step up
        assertEquals(1.5f, CarButtons.nextSpeed(1.3f))
        assertEquals("1x", CarButtons.speedLabel(1f))
        assertEquals("0.75x", CarButtons.speedLabel(0.75f))
        assertEquals("3x", CarButtons.speedLabel(3f))
    }

    @Test fun carMessagesNameTheProblemWithoutARetryButton() {
        assertTrue(!CarMessages.forPlayback(RecoveryPolicy.NO_CONNECTION).contains("Retry"))
        assertEquals(SessionError.ERROR_IO, CarMessages.codeFor(RecoveryPolicy.CHECK_CONNECTION))
        assertEquals(SessionError.ERROR_SESSION_AUTHENTICATION_EXPIRED, CarMessages.codeFor(CarMessages.SIGN_IN))
        assertNotEquals(SessionError.ERROR_IO, CarMessages.codeFor("something else"))
        assertEquals("Something odd", CarMessages.forPlayback("Something odd"))
    }

    @Test fun theOnePlatformLayoutIsTheCarsWhileACarIsConnected() {
        val car = listOf("car")
        val notification = listOf("notification")
        assertEquals(car, CarButtons.platformLayout(true, car, notification))
        assertEquals(notification, CarButtons.platformLayout(false, car, notification))
    }

    @Test fun onlyRealPlaybackErrorsReachTheCar() {
        assertTrue(CarMessages.isCarError(RecoveryPolicy.CHECK_CONNECTION))
        assertTrue(CarMessages.isCarError(RecoveryPolicy.NO_CONNECTION))
        assertTrue(!CarMessages.isCarError("Downloading\u2026"))
    }
}
