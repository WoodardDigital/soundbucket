package com.woodarddigital.soundbucket.screenshot

import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement

// The screenshot rule freezes the clock, so a click that opens a sheet or changes state needs the apply notification and a
// few frames before the next assertion. These helpers do that in one call.

/** Lets state written since the last frame reach the composition, then runs [frames] settle steps (600 ms each). */
fun ScreenshotRule.flush(frames: Int = 1) {
    compose.runOnUiThread { Snapshot.sendApplyNotifications() }
    repeat(frames) { settle() }
}

fun ScreenshotRule.tap(tag: String, frames: Int = 1) {
    compose.onNodeWithTag(tag).performClick()
    flush(frames)
}

fun ScreenshotRule.tapText(text: String, frames: Int = 1) {
    compose.onNodeWithText(text).performClick()
    flush(frames)
}

/** Types into the text field inside the node tagged [tag] (the design system tags the field's container). */
fun ScreenshotRule.typeInto(tag: String, text: String, frames: Int = 1): SemanticsNodeInteraction {
    val field = compose.onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag(tag)))
    field.performTextInput(text)
    flush(frames)
    return field
}

/** Replaces the text of the field inside the node tagged [tag]. */
fun ScreenshotRule.replaceIn(tag: String, text: String, frames: Int = 1) {
    compose.onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag(tag))).performTextReplacement(text)
    flush(frames)
}
