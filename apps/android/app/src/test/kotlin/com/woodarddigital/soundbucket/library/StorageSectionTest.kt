package com.woodarddigital.soundbucket.library

import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import com.woodarddigital.soundbucket.core.model.StorageLibrary
import com.woodarddigital.soundbucket.core.model.StorageSummary
import com.woodarddigital.soundbucket.screenshot.ScreenshotTest
import com.woodarddigital.soundbucket.screenshot.ScreenshotTheme
import org.junit.Test

/** The Storage section on Library lists only libraries that use storage. */
class StorageSectionTest : ScreenshotTest() {
    private fun show(vararg libs: StorageLibrary) {
        screenshots.show(ScreenshotTheme.Modern) {
            LibraryContent(
                LibraryUiState(loaded = true, role = LibraryRole.Listener, storage = StorageSummary(libs.toList(), null)),
                LibraryActions(),
            )
        }
        screenshots.settle()
    }

    @Test fun leavesOutLibrariesThatUseNoStorage() {
        show(StorageLibrary("b1", "Audiobooks", "book", 4_100_000_000, 40), StorageLibrary("p1", "Podcasts", "podcast", 0, 12))
        screenshots.compose.onNodeWithTag("storage_b1", useUnmergedTree = true).assertExists()
        screenshots.compose.onNodeWithTag("storage_p1", useUnmergedTree = true).assertDoesNotExist()
    }

    @Test fun hidesTheSectionWhenNothingUsesStorage() {
        show(StorageLibrary("p1", "Podcasts", "podcast", 0, 12))
        screenshots.compose.onNodeWithText("Storage").assertDoesNotExist()
    }
}
