package com.woodarddigital.soundbucket.a5

import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import com.woodarddigital.soundbucket.account.AccountViewModel
import com.woodarddigital.soundbucket.account.TotpSheet
import com.woodarddigital.soundbucket.admin.AdminContent
import com.woodarddigital.soundbucket.admin.AdminTags
import com.woodarddigital.soundbucket.admin.AdminUiState
import com.woodarddigital.soundbucket.admin.AdminViewModel
import com.woodarddigital.soundbucket.admin.NoAdminCommands
import com.woodarddigital.soundbucket.books.FakeNetwork
import com.woodarddigital.soundbucket.common.StepUpFields
import com.woodarddigital.soundbucket.common.stepUpCanConfirm
import com.woodarddigital.soundbucket.common.stepUpProofOf
import com.woodarddigital.soundbucket.common.StepUpTags
import com.woodarddigital.soundbucket.core.data.AdminOverview
import com.woodarddigital.soundbucket.core.data.AdminRepository
import com.woodarddigital.soundbucket.core.data.StepUpFactor
import com.woodarddigital.soundbucket.core.data.StepUpPrompt
import com.woodarddigital.soundbucket.core.data.StepUpProof
import com.woodarddigital.soundbucket.core.model.AdminUser
import com.woodarddigital.soundbucket.core.model.CreateInviteRequest
import com.woodarddigital.soundbucket.core.network.SoundBucketJson
import com.woodarddigital.soundbucket.core.network.managementMessage
import com.woodarddigital.soundbucket.screenshot.ScreenSize
import com.woodarddigital.soundbucket.screenshot.ScreenshotTest
import com.woodarddigital.soundbucket.screenshot.ScreenshotTheme
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

private const val USER = """{"id":"u2","username":"bob","displayName":"Bob","adminLabel":null,"isAdmin":false,"disabled":false,"totpEnabled":true,"createdAt":1}"""
private const val LIB1 = """{"id":"l1","name":"Classics","kind":"book","prefix":"books/"}"""
private const val REQUIRED_PW = """{"error":{"code":"step_up_required","message":"x","factors":["password"]}}"""
private const val REQUIRED_PW_TOTP = """{"error":{"code":"step_up_required","message":"x","factors":["password","totp"]}}"""
private const val FAILED = """{"error":{"code":"step_up_failed","message":"x","factors":["password","totp"]}}"""

/** The admin actions that ask for the password again (step-up), the recovery-code code, and the purge body. */
class AdminStepUpTest {
    @get:Rule val tmp = TemporaryFolder()
    @get:Rule val main = EagerMainRule()
    private lateinit var t: A5Rig

    @After fun tearDown() { if (::t.isInitialized) t.shutdown() }

    private fun routes() {
        t.route("GET /api/admin/users", body = """{"users":[$USER]}""")
        t.route("GET /api/admin/libraries", body = """{"libraries":[$LIB1]}""")
        t.route("GET /api/admin/invites", body = """{"invites":[]}""")
        t.route("GET /api/admin/libraries/l1/grants", body = """{"grants":[]}""")
        t.route("GET /api/libraries", body = """{"libraries":[]}""")
        t.route("GET /api/admin/uploads", body = """{"readOnly":false,"enabled":true,"lifecycle":"none","uploads":[]}""")
        t.route("GET /api/admin/lidarr", 404, """{"error":{"code":"not_found","message":"x"}}""")
    }

    private suspend fun start(): AdminViewModel {
        t = A5Rig(tmp.newFolder())
        routes()
        return AdminViewModel(t.admin, t.me).also { it.state.await { s -> s.overview != null } }
    }

    @Test fun passwordResetAsksThenRetriesWithThePasswordOnly() = runBlocking {
        val vm = start()
        t.routeSequence("POST /api/admin/users/u2/password-reset", 403 to REQUIRED_PW, 200 to """{"code":"tok1","expiresAt":9}""")
        vm.resetPassword("u2")
        val prompt = vm.state.await { it.stepUp != null }.stepUp!!
        assertEquals(listOf(StepUpFactor.Password), prompt.factors)
        vm.answerStepUp(StepUpProof.Password("my-admin-password"))
        assertTrue(vm.state.await { it.link != null }.link!!.link.url.endsWith("/reset/tok1"))
        assertNull(vm.state.await { it.stepUp == null }.stepUp)
        val calls = t.requests("POST /api/admin/users/u2/password-reset")
        assertEquals(2, calls.size)
        assertEquals("{}", calls[0].body.readUtf8())
        assertEquals("""{"currentPassword":"my-admin-password"}""", calls[1].body.readUtf8())
    }

    @Test fun twoFactorResetAsksForBothFactorsAndSendsTheCode() = runBlocking {
        val vm = start()
        t.routeSequence("POST /api/admin/users/u2/totp-reset", 403 to REQUIRED_PW_TOTP, 200 to """{"ok":true}""")
        vm.resetTotp("u2")
        assertEquals(listOf(StepUpFactor.Password, StepUpFactor.Totp), vm.state.await { it.stepUp != null }.stepUp!!.factors)
        vm.answerStepUp(StepUpProof.Password("pw", "123456"))
        vm.state.await { it.message == "Two-factor reset. Their sessions ended." }
        assertEquals("""{"currentPassword":"pw","totpCode":"123456"}""", t.requests("POST /api/admin/users/u2/totp-reset")[1].body.readUtf8())
    }

    @Test fun aWrongPasswordShowsTheMessageAndLetsThemTryAgain() = runBlocking {
        val vm = start()
        t.routeSequence("POST /api/admin/users/u2/totp-reset", 403 to REQUIRED_PW_TOTP, 403 to FAILED, 200 to """{"ok":true}""")
        vm.resetTotp("u2")
        val first = vm.state.await { it.stepUp != null }.stepUp!!
        vm.answerStepUp(StepUpProof.Password("bad", "000000"))
        val again = vm.state.await { it.stepUp?.attempt?.let { a -> a > first.attempt } == true }.stepUp!!
        assertEquals("Wrong password or code", again.error)
        vm.answerStepUp(StepUpProof.Password("good", "123456"))
        vm.state.await { it.message == "Two-factor reset. Their sessions ended." }
        Unit
    }

    @Test fun cancellingLeavesEverythingUnchangedAndSilent() = runBlocking {
        val vm = start()
        t.routeSequence("POST /api/admin/users/u2/totp-reset", 403 to REQUIRED_PW_TOTP, 200 to """{"ok":true}""")
        vm.resetTotp("u2")
        vm.state.await { it.stepUp != null }
        vm.answerStepUp(null)
        val s = vm.state.await { it.stepUp == null && !it.busy }
        assertNull(s.dialogError)
        assertNull(s.message)
        assertEquals(1, t.requests("POST /api/admin/users/u2/totp-reset").size)
    }

    @Test fun addingAnAdminAsksForTheProofAndSendsItWithTheBody() = runBlocking {
        val vm = start()
        t.routeSequence("POST /api/admin/users", 403 to REQUIRED_PW, 201 to """{"user":${USER.replace("\"isAdmin\":false", "\"isAdmin\":true")}}""")
        vm.createUser("carol", "a-long-password-1", null, true)
        vm.state.await { it.stepUp != null }
        vm.answerStepUp(StepUpProof.Password("admin-pw"))
        vm.state.await { it.message == "User created." }
        val sent = t.requests("POST /api/admin/users")[1].body.readUtf8()
        assertTrue(sent, sent.contains("\"isAdmin\":true") && sent.contains("\"currentPassword\":\"admin-pw\""))
    }

    @Test fun addingAMemberNeverPrompts() = runBlocking {
        val vm = start()
        t.route("POST /api/admin/users", 201, """{"user":$USER}""")
        vm.createUser("carol", "a-long-password-1", null, false)
        vm.state.await { it.message == "User created." }
        assertNull(vm.state.value.stepUp)
        assertFalse(t.requests("POST /api/admin/users").single().body.readUtf8().contains("currentPassword"))
    }

    @Test fun promotingToAdminCarriesTheProofInThePatch() = runBlocking {
        val vm = start()
        t.routeSequence("PATCH /api/admin/users/u2", 403 to REQUIRED_PW_TOTP, 200 to """{"user":$USER}""")
        vm.updateUser("u2", mapOf("isAdmin" to true), "Saved.")
        vm.state.await { it.stepUp != null }
        vm.answerStepUp(StepUpProof.Password("pw", "123456"))
        vm.state.await { it.message == "Saved." }
        assertEquals(
            """{"isAdmin":true,"currentPassword":"pw","totpCode":"123456"}""",
            t.requests("PATCH /api/admin/users/u2")[1].body.readUtf8(),
        )
    }

    @Test fun inviteWithMakeAdminCarriesTheProof() = runBlocking {
        val vm = start()
        t.routeSequence("POST /api/admin/invites", 403 to REQUIRED_PW, 201 to """{"code":"inv1","expiresAt":9,"id":"i1"}""")
        vm.createInvite(CreateInviteRequest(expiresInHours = 24, makeAdmin = true))
        vm.state.await { it.stepUp != null }
        vm.answerStepUp(StepUpProof.Password("pw"))
        vm.state.await { it.link != null }
        val sent = t.requests("POST /api/admin/invites")[1].body.readUtf8()
        assertTrue(sent, sent.contains("\"makeAdmin\":true") && sent.contains("\"currentPassword\":\"pw\""))
    }

    @Test fun refusingYourOwnAccountPointsToTheAccountScreen() = runBlocking {
        val vm = start()
        t.route("POST /api/admin/users/u2/password-reset", 403, """{"error":{"code":"self_target_refused","message":"x"}}""")
        vm.resetPassword("u2")
        val e = vm.state.await { it.dialogError != null }.dialogError!!
        assertTrue(e, e.contains("Account screen"))
        assertNull(vm.state.value.stepUp)
    }

    @Test fun theSignedInAdminsIdIsKnownForTheOwnRow() = runBlocking {
        val vm = start()
        assertEquals("u1", vm.state.await { it.selfId != null }.selfId)
    }

    @Test fun startingAPurgeSendsTheLibraryName() = runBlocking {
        val vm = start()
        t.route("GET /api/libraries/l1/removal", body = """{"library":{"id":"l1","name":"Classics","owned":false},"purge":{"available":true,"objects":4,"bytes":100},"warnings":[]}""")
        t.route("POST /api/libraries/l1/purge", 202, """{"purge":{"jobId":"j1","libraryId":"l1","libraryName":"Classics","state":"done","total":{"objects":4,"bytes":100},"deleted":{"objects":4,"bytes":100},"remaining":{"objects":0,"bytes":0}}}""")
        vm.openRemoval("l1", "Classics")
        vm.state.await { it.removal?.removal != null }
        vm.setRemovalVisible(true)
        vm.purgeLibrary()
        vm.state.await { it.message == "Library and files deleted." }
        assertEquals("""{"confirmName":"Classics"}""", t.requests("POST /api/libraries/l1/purge").single().body.readUtf8())
    }

    @Test fun auditFilterListsTheStepUpActions() {
        assertTrue("stepup.ok" in AdminRepository.AUDIT_ACTIONS)
        assertTrue("stepup.fail" in AdminRepository.AUDIT_ACTIONS)
    }

    @Test fun stepUpErrorsHaveSentences() {
        fun msg(code: String, status: Int = 403) = com.woodarddigital.soundbucket.core.network.ApiException(status, code, "x").managementMessage()
        assertEquals("Wrong password or code", msg("step_up_failed"))
        assertEquals("Confirm with your password to do this.", msg("step_up_required"))
        assertTrue(msg("self_target_refused").contains("Account screen"))
    }
}

class RecoveryCodesStepUpTest {
    @get:Rule val tmp = TemporaryFolder()
    @get:Rule val main = EagerMainRule()
    private lateinit var t: A5Rig

    @After fun tearDown() = t.shutdown()

    private fun vm(): AccountViewModel {
        t = A5Rig(tmp.newFolder(), com.woodarddigital.soundbucket.music.FakeMeRepository(A5Rig.admin().copy(user = A5Rig.user(true, totp = true))))
        t.route("GET /api/me/sessions", body = """{"sessions":[]}""")
        return AccountViewModel(t.account, t.rig.auth, t.me, FakeNetwork(true))
    }

    @Test fun theCodeIsSentWithThePassword() = runBlocking {
        val vm = vm()
        t.route("POST /api/me/recovery-codes", body = """{"recoveryCodes":["a-1","b-2"]}""")
        vm.regenerateCodes("pw", " 123456 ")
        assertTrue(vm.state.await { it.sheet is TotpSheet.Codes }.sheet is TotpSheet.Codes)
        assertEquals("""{"password":"pw","code":"123456"}""", t.requests("POST /api/me/recovery-codes").single().body.readUtf8())
    }

    @Test fun eachFailureHasAClearMessage() = runBlocking {
        val vm = vm()
        t.route("POST /api/me/recovery-codes", 403, """{"error":{"code":"invalid_code","message":"x"}}""")
        vm.regenerateCodes("pw", "000000")
        assertEquals("That code isn't right. Try again.", vm.state.await { it.error != null }.error)

        t.route("POST /api/me/recovery-codes", 403, """{"error":{"code":"invalid_credentials","message":"x"}}""")
        vm.regenerateCodes("bad", "123456")
        assertEquals("Wrong password", vm.state.await { it.error == "Wrong password" }.error)

        t.route("POST /api/me/recovery-codes", 403, REQUIRED_PW_TOTP)
        vm.regenerateCodes("pw", "123456")
        assertEquals("Confirm with your password to do this.", vm.state.await { it.error == "Confirm with your password to do this." }.error)
    }
}

class StepUpUiTest : ScreenshotTest() {
    private val c get() = screenshots.compose

    @Test fun theOwnRowHasNoPasswordOrTwoFactorReset() {
        val me = SoundBucketJson.decodeFromString(AdminUser.serializer(), USER.replace("\"u2\"", "\"u1\""))
        val other = SoundBucketJson.decodeFromString(AdminUser.serializer(), USER)
        val overview = AdminOverview(listOf(me, other), emptyList(), emptyList(), emptyMap(), emptyMap())
        val base = AdminUiState(loading = false, overview = overview, selfId = "u1")

        screenshots.show(ScreenshotTheme.Modern, ScreenSize.phoneTall(2300)) { AdminContent(base.copy(selectedUserId = "u1"), NoAdminCommands, {}) }
        c.mainClock.autoAdvance = true
        screenshots.settle()
        assertEquals(0, c.onAllNodesWithTag(AdminTags.ResetPassword).fetchSemanticsNodes().size)
        assertEquals(0, c.onAllNodesWithTag(AdminTags.ResetTotp).fetchSemanticsNodes().size)
    }

    @Test fun anotherAdminsRowKeepsBothResets() {
        val other = SoundBucketJson.decodeFromString(AdminUser.serializer(), USER)
        val overview = AdminOverview(listOf(other), emptyList(), emptyList(), emptyMap(), emptyMap())
        val state = AdminUiState(loading = false, overview = overview, selfId = "u1", selectedUserId = "u2")
        screenshots.show(ScreenshotTheme.Modern, ScreenSize.phoneTall(2300)) { AdminContent(state, NoAdminCommands, {}) }
        c.mainClock.autoAdvance = true
        screenshots.settle()
        c.onNodeWithTag(AdminTags.ResetPassword).assertExists()
        c.onNodeWithTag(AdminTags.ResetTotp).assertExists()
    }

    @Test fun theFieldsAskOnlyForTheNamedFactors() {
        screenshots.show(ScreenshotTheme.Modern, ScreenSize.phoneTall(1200)) {
            StepUpFields(StepUpPrompt(listOf(StepUpFactor.Password, StepUpFactor.Totp), error = "Wrong password or code"), "", {}, "", {})
        }
        screenshots.settle()
        c.onNodeWithTag(StepUpTags.PwField).assertExists()
        c.onNodeWithTag(StepUpTags.Code).assertExists()
        c.onNodeWithText("Wrong password or code").assertExists()
    }

    @Test fun passwordOnlyFieldsHaveNoCodeField() {
        screenshots.show(ScreenshotTheme.Modern, ScreenSize.phoneTall(1200)) { StepUpFields(StepUpPrompt(listOf(StepUpFactor.Password)), "", {}, "", {}) }
        screenshots.settle()
        c.onNodeWithTag(StepUpTags.PwField).assertExists()
        assertEquals(0, c.onAllNodesWithTag(StepUpTags.Code).fetchSemanticsNodes().size)
    }

    @Test fun theAnswerCarriesOnlyWhatWasAskedFor() {
        val both = StepUpPrompt(listOf(StepUpFactor.Password, StepUpFactor.Totp))
        val pw = StepUpPrompt(listOf(StepUpFactor.Password))
        assertEquals(StepUpProof.Password("pw", "123456"), stepUpProofOf(both, "pw", " 123456 "))
        assertEquals(StepUpProof.Password("pw", null), stepUpProofOf(pw, "pw", "stale code"))
        assertFalse(stepUpCanConfirm(both, "pw", ""))
        assertTrue(stepUpCanConfirm(both, "pw", "123456"))
        assertTrue(stepUpCanConfirm(pw, "pw", ""))
        assertFalse(stepUpCanConfirm(pw, "", ""))
        assertFalse(stepUpCanConfirm(pw.copy(busy = true), "pw", ""))
    }
}
