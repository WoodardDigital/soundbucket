package com.woodarddigital.soundbucket.screenshot

import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.assertIsDisplayed
import com.woodarddigital.soundbucket.core.designsystem.CoverRef
import com.woodarddigital.soundbucket.core.designsystem.SbListRow
import com.woodarddigital.soundbucket.core.designsystem.SbScreenScaffold
import org.junit.Test

/** Pictures of the shared UI kit in the three palettes. */
class KitScreenshotTest : ScreenshotTest() {
    @Test fun galleryTop() = screenshots.assertScreen("kit_gallery_top", size = ScreenSize.phoneTall(1300)) { KitGalleryTop() }

    @Test fun galleryBottom() = screenshots.assertScreen("kit_gallery_bottom", size = ScreenSize.phoneTall(1700)) { KitGalleryBottom() }

    /** The scaffold with pull to refresh and a list: the shape every screen starts from. */
    @Test fun scaffold() {
        screenshots.assertScreen("kit_scaffold") {
            SbScreenScaffold("Books", onRefresh = {}) {
                LazyColumn {
                    items((1..12).toList()) { i -> SbListRow("Book $i", subtitle = "Author $i", cover = CoverRef("id$i"), onClick = {}) }
                }
            }
        }
        screenshots.compose.onNodeWithText("Book 1").assertIsDisplayed()
    }
}
