package com.woodarddigital.soundbucket.a6

import com.woodarddigital.soundbucket.account.AboutInfo
import com.woodarddigital.soundbucket.account.AccountActions
import com.woodarddigital.soundbucket.account.AccountContent
import com.woodarddigital.soundbucket.account.AccountUiState
import com.woodarddigital.soundbucket.a5.A5Rig
import com.woodarddigital.soundbucket.auth.ResetContent
import com.woodarddigital.soundbucket.auth.ResetUiState
import com.woodarddigital.soundbucket.core.data.MeSnapshot
import com.woodarddigital.soundbucket.screenshot.ScreenSize
import com.woodarddigital.soundbucket.screenshot.ScreenshotTest
import org.junit.Test

/** The A6 screens in the three palettes. */
class A6ScreenshotTest : ScreenshotTest() {
    @Test fun resetForm() = screenshots.assertScreen("a6_reset_form") {
        ResetContent(ResetUiState(password = "a long enough passphrase", confirm = "a long enough", server = "sb.example.com"), {}, {}, {}, {})
    }

    @Test fun resetExpired() = screenshots.assertScreen("a6_reset_expired") {
        ResetContent(ResetUiState(expired = true), {}, {}, {}, {})
    }

    @Test fun accountAboutWithNewerServerBanner() = screenshots.assertScreen("a6_account_about", size = ScreenSize.phoneTall(2300)) {
        AccountContent(
            AccountUiState(me = MeSnapshot(user = A5Rig.user(false, false))),
            AccountActions(),
            about = AboutInfo(appVersion = "1.0.0", serverVersion = "0.2.0", serverNewer = true),
        )
    }
}
