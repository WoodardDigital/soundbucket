package com.woodarddigital.soundbucket.a5

import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import com.woodarddigital.soundbucket.account.AccountActions
import com.woodarddigital.soundbucket.account.AccountContent
import com.woodarddigital.soundbucket.account.AccountTags
import com.woodarddigital.soundbucket.account.AccountUiState
import com.woodarddigital.soundbucket.admin.AdminContent
import com.woodarddigital.soundbucket.admin.AdminPasskeysUi
import com.woodarddigital.soundbucket.admin.AdminTags
import com.woodarddigital.soundbucket.admin.AdminUiState
import com.woodarddigital.soundbucket.admin.NoAdminCommands
import com.woodarddigital.soundbucket.auth.PasskeyOfferScreen
import com.woodarddigital.soundbucket.auth.PasskeyOfferUi
import com.woodarddigital.soundbucket.common.StepUpFields
import com.woodarddigital.soundbucket.common.StepUpTags
import com.woodarddigital.soundbucket.core.data.AdminOverview
import com.woodarddigital.soundbucket.core.data.MeSnapshot
import com.woodarddigital.soundbucket.core.data.StepUpFactor
import com.woodarddigital.soundbucket.core.data.StepUpPrompt
import com.woodarddigital.soundbucket.core.model.AdminUser
import com.woodarddigital.soundbucket.core.model.MePasskeys
import com.woodarddigital.soundbucket.core.model.PasskeyView
import com.woodarddigital.soundbucket.screenshot.ScreenSize
import com.woodarddigital.soundbucket.screenshot.ScreenshotTest
import com.woodarddigital.soundbucket.screenshot.ScreenshotTheme
import org.junit.Assert.assertEquals
import org.junit.Test

/** The passkey pieces of Account, Admin and the step-up prompt. Fixed dates, so the pictures never change by themselves. */
class PasskeyScreenshotTest : ScreenshotTest() {
    private val t0 = 1_760_000_000_000L
    private val rows = listOf(
        PasskeyView("p1", "Pixel 9", t0, t0 + 86_400_000L, synced = true, deviceType = "multi_device", transports = listOf("internal", "hybrid"), usable = true, rpId = "sb.example.com"),
        PasskeyView("p2", "YubiKey 5C", t0, null, synced = false, deviceType = "single_device", transports = listOf("usb", "nfc"), usable = true, rpId = "sb.example.com"),
        PasskeyView("p3", "Old laptop", t0, null, synced = true, deviceType = "multi_device", usable = false, rpId = "old.example.com"),
    )

    private fun account(available: Boolean = true) = AccountUiState(
        me = MeSnapshot(user = A5Rig.user(false, totp = true), passkeys = MePasskeys(available, "sb.example.com", "https://sb.example.com", if (available) null else "public_url_is_ip", 2, 10)),
        sessions = emptyList(),
        passkeysOnDevice = true,
        passkeys = rows,
    )

    @Test fun accountPasskeys() = screenshots.assertScreen("passkeys_account", size = ScreenSize.phoneTall(2600)) {
        AccountContent(account(), AccountActions())
    }

    @Test fun accountPasskeysOffOnTheServer() {
        screenshots.show(ScreenshotTheme.Modern, ScreenSize.phoneTall(2600)) { AccountContent(account(available = false), AccountActions()) }
        screenshots.settle()
        // Old rows stay removable; nothing can be added, and the dialogs offer no passkey.
        assertEquals(0, screenshots.compose.onAllNodesWithTag(AccountTags.AddPasskey).fetchSemanticsNodes().size)
        assertEquals(0, screenshots.compose.onAllNodesWithTag(AccountTags.PasskeyInstead).fetchSemanticsNodes().size)
        screenshots.compose.onNodeWithTag(AccountTags.removePasskey("p3")).assertExists()
    }

    @Test fun passkeyOffer() = screenshots.assertScreen("passkeys_offer") {
        PasskeyOfferScreen(PasskeyOfferUi(), {}, {}, {})
    }

    @Test fun passkeyOfferAdded() = screenshots.assertScreen("passkeys_offer_added") {
        PasskeyOfferScreen(PasskeyOfferUi(addedName = "Pixel 9"), {}, {}, {})
    }

    @Test fun adminUserPasskeys() = screenshots.assertScreen("passkeys_admin_user", size = ScreenSize.phoneTall(2300)) {
        val bob = AdminUser("u1", "bob", "Bob", null, false, false, true, t0, passkeyCount = 3)
        val overview = AdminOverview(listOf(bob), emptyList(), emptyList(), emptyMap(), emptyMap())
        AdminContent(
            AdminUiState(loading = false, overview = overview, selectedUserId = "u1", passkeys = AdminPasskeysUi("u1", rows)),
            NoAdminCommands, {},
        )
    }

    @Test fun stepUpWithAPasskey() {
        // The fields alone have no surface of their own, so this checks the button rather than recording a picture.
        screenshots.show(ScreenshotTheme.Modern, ScreenSize.phoneTall(1200)) {
            StepUpFields(StepUpPrompt(listOf(StepUpFactor.Password, StepUpFactor.Totp, StepUpFactor.Passkey), passkey = true), "", {}, "", {})
        }
        screenshots.settle()
        screenshots.compose.onNodeWithTag(StepUpTags.Passkey).assertExists()
    }

    @Test fun stepUpWithoutAPasskeyFactor() {
        screenshots.show(ScreenshotTheme.Modern, ScreenSize.phoneTall(1200)) {
            StepUpFields(StepUpPrompt(listOf(StepUpFactor.Password, StepUpFactor.Passkey), passkey = false), "", {}, "", {})
        }
        screenshots.settle()
        assertEquals(0, screenshots.compose.onAllNodesWithTag(StepUpTags.Passkey).fetchSemanticsNodes().size)
    }
}
