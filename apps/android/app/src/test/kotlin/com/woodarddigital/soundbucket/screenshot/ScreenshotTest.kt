package com.woodarddigital.soundbucket.screenshot

import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/** Base class for Compose screenshot tests: Robolectric native graphics, a 393 x 851 dp phone, no Hilt. */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = "w393dp-h851dp-420dpi")
abstract class ScreenshotTest {
    @get:Rule val screenshots = ScreenshotRule()
}
