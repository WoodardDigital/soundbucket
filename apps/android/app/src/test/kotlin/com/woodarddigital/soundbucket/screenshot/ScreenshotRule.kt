package com.woodarddigital.soundbucket.screenshot

import androidx.activity.ComponentActivity
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.test.junit4.AndroidComposeTestRule
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onRoot
import androidx.test.ext.junit.rules.ActivityScenarioRule
import com.github.takahirom.roborazzi.RoborazziOptions
import com.github.takahirom.roborazzi.captureRoboImage
import com.woodarddigital.soundbucket.core.designsystem.LocalSbLoadCovers
import com.woodarddigital.soundbucket.core.designsystem.SchemeChoice
import com.woodarddigital.soundbucket.core.designsystem.SoundBucketTheme
import com.woodarddigital.soundbucket.core.designsystem.ThemeChoice
import com.woodarddigital.soundbucket.core.designsystem.ThemeName
import org.junit.rules.TestRule
import org.junit.runner.Description
import org.junit.runners.model.Statement
import org.robolectric.RuntimeEnvironment

/** The three palettes the app has. [suffix] ends the file name: `<screen>_<suffix>.png`. */
enum class ScreenshotTheme(val suffix: String, val choice: ThemeChoice) {
    Modern("modern", ThemeChoice(ThemeName.Modern, SchemeChoice.Dark)),
    ClassicLight("classic_light", ThemeChoice(ThemeName.Classic, SchemeChoice.Light)),
    ClassicDark("classic_dark", ThemeChoice(ThemeName.Classic, SchemeChoice.Dark)),
    ;

    companion object {
        val All: List<ScreenshotTheme> = entries
    }
}

/** A window size in dp at 420 dpi. [tag] is added to the file name for anything but the phone. */
data class ScreenSize(val widthDp: Int, val heightDp: Int, val tag: String = "") {
    val qualifiers: String get() = "w${widthDp}dp-h${heightDp}dp-420dpi"

    companion object {
        /** The default: a 393 x 851 dp phone. */
        val Phone = ScreenSize(393, 851)

        /** A phone-wide window as tall as you need, for long screens and the component gallery. */
        fun phoneTall(heightDp: Int) = ScreenSize(393, heightDp)

        /** A tablet in portrait, 840 dp wide: the shell uses its rail and grids use 4 columns. Files end `_tablet`. */
        val Tablet = ScreenSize(840, 1180, tag = "tablet")
    }
}

/**
 * Renders a composable in a Robolectric window and compares it with a committed PNG under `src/test/screenshots`.
 * Roborazzi's Gradle tasks choose the mode: `recordRoborazziDebug` writes the PNGs, `verifyRoborazziDebug` compares,
 * and a plain `testDebugUnitTest` only renders (no files touched).
 *
 * ```
 * class FooScreenshotTest : ScreenshotTest() {
 *     @Test fun foo() = screenshots.assertScreen("foo") { FooScreen(fakeState) }
 * }
 * ```
 *
 * Covers are never fetched (`LocalSbLoadCovers` is off), animations are frozen and time is advanced by a fixed amount
 * before each capture, so the output is the same on every run.
 */
class ScreenshotRule : TestRule {
    val compose: AndroidComposeTestRule<ActivityScenarioRule<ComponentActivity>, ComponentActivity> = createAndroidComposeRule<ComponentActivity>()

    override fun apply(base: Statement, description: Description): Statement = compose.apply(base, description)

    /**
     * Draws [content] under each of [themes] at [size] and checks `<name>_<theme>[_<size tag>].png`. The content is
     * composed once and the theme is switched underneath it, so keep per-screen state in [content] as you would in the app.
     */
    fun assertScreen(
        name: String,
        themes: List<ScreenshotTheme> = ScreenshotTheme.All,
        size: ScreenSize = ScreenSize.Phone,
        content: @Composable () -> Unit,
    ) {
        val current = show(themes.first(), size, content)
        themes.forEach { theme ->
            compose.runOnUiThread {
                current.value = theme
                Snapshot.sendApplyNotifications()
            }
            settle()
            val file = listOf(name, theme.suffix, size.tag).filter { it.isNotEmpty() }.joinToString("_")
            compose.onRoot().captureRoboImage("src/test/screenshots/$file.png", Options)
        }
    }

    /**
     * Composes [content] once under [theme] in a window of [size] and returns the theme holder (set `.value` to switch
     * palette under the live content). Use it directly for interaction tests; use [assertScreen] for pictures.
     */
    fun show(theme: ScreenshotTheme, size: ScreenSize = ScreenSize.Phone, content: @Composable () -> Unit): MutableState<ScreenshotTheme> {
        RuntimeEnvironment.setQualifiers(size.qualifiers)
        compose.mainClock.autoAdvance = false // indeterminate spinners animate forever; we step time ourselves
        val current = mutableStateOf(theme)
        compose.setContent {
            CompositionLocalProvider(LocalSbLoadCovers provides false) {
                val t = current.value
                SoundBucketTheme(choice = t.choice, systemDark = t.choice.scheme == SchemeChoice.Dark) { content() }
            }
        }
        return current
    }

    /** Lets composition, layout and the first frames of any animation finish: a fixed 600 ms of frozen-clock time. */
    fun settle() {
        compose.mainClock.advanceTimeBy(600)
        compose.waitForIdle()
    }

    private companion object {
        /** Anti-aliasing can differ by a hair between machines; a layout change differs by far more than this. */
        val Options = RoborazziOptions(
            compareOptions = RoborazziOptions.CompareOptions(changeThreshold = 0.005f),
        )
    }
}
