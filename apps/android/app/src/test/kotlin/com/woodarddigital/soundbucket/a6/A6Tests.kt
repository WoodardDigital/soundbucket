package com.woodarddigital.soundbucket.a6

import androidx.lifecycle.SavedStateHandle
import com.woodarddigital.soundbucket.Rig
import com.woodarddigital.soundbucket.account.MAX_TESTED_SERVER_VERSION
import com.woodarddigital.soundbucket.account.ServerVersionPolicy
import com.woodarddigital.soundbucket.auth.ResetUiState
import com.woodarddigital.soundbucket.auth.ResetViewModel
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.withTimeout
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

@OptIn(ExperimentalCoroutinesApi::class)
class ResetViewModelTest {
    @get:Rule val tmp = TemporaryFolder()
    private lateinit var rig: Rig
    private lateinit var vm: ResetViewModel

    @Before fun setUp() {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        rig = Rig(tmp.root)
        vm = ResetViewModel(rig.auth, SavedStateHandle(mapOf("token" to "tok_ABCDEFGH12345")))
    }

    @After fun tearDown() {
        rig.shutdown()
        Dispatchers.resetMain()
    }

    private fun settled(): ResetUiState = runBlocking { withTimeout(5_000) { vm.state.first { !it.loading && (it.done || it.expired || it.error != null) } } }

    @Test fun submitNeedsAMatchingPair() {
        assertFalse(vm.state.value.canSubmit)
        vm.onPassword("a long enough passphrase")
        assertFalse(vm.state.value.canSubmit)
        vm.onConfirm("different")
        assertTrue(vm.state.value.mismatch)
        assertFalse(vm.state.value.canSubmit)
        vm.onConfirm("a long enough passphrase")
        assertFalse(vm.state.value.mismatch)
        assertTrue(vm.state.value.canSubmit)
    }

    @Test fun savingPostsTheNewPasswordToTheTokenRouteAndDoesNotSignIn() {
        rig.server.enqueue(rig.json(200, """{"ok":true}"""))
        vm.onPassword("a long enough passphrase"); vm.onConfirm("a long enough passphrase")
        vm.submit()
        val s = settled()
        assertTrue(s.done)
        assertEquals("", s.password)
        val req = rig.server.takeRequest()
        assertEquals("POST", req.method)
        assertEquals("/api/password-resets/tok_ABCDEFGH12345", req.path)
        assertEquals("""{"newPassword":"a long enough passphrase"}""", req.body.readUtf8())
        assertNull("the reset route does not sign anyone in", runBlocking { rig.tokens.token() })
    }

    @Test fun anExpiredLinkShowsTheExpiredPage() {
        rig.server.enqueue(rig.json(410, """{"error":{"code":"invalid_reset_token","message":"gone"}}"""))
        vm.onPassword("a long enough passphrase"); vm.onConfirm("a long enough passphrase")
        vm.submit()
        val s = settled()
        assertTrue(s.expired)
        assertFalse(s.done)
    }

    @Test fun aRejectedPasswordKeepsTheFormWithTheServersRule() {
        rig.server.enqueue(rig.json(400, """{"error":{"code":"invalid_password","message":"too short"}}"""))
        vm.onPassword("short"); vm.onConfirm("short")
        vm.submit()
        val s = settled()
        assertFalse(s.expired)
        assertEquals("Password must be 12 to 256 characters and different from the username.", s.error)
        // Editing clears the message.
        vm.onPassword("short2")
        assertNull(vm.state.value.error)
    }

    @Test fun anEmptyTokenIsExpiredFromTheStart() {
        val empty = ResetViewModel(rig.auth, SavedStateHandle())
        assertTrue(empty.state.value.expired)
    }
}

class ServerVersionPolicyTest {
    @Test fun patchAndSameMinorNeverRaiseTheBanner() {
        assertFalse(ServerVersionPolicy.isNewerThanTested("0.1.0", "0.1.0"))
        assertFalse(ServerVersionPolicy.isNewerThanTested("0.1.9", "0.1.0"))
        assertFalse(ServerVersionPolicy.isNewerThanTested("0.0.9", "0.1.0"))
    }

    @Test fun aNewerMinorOrMajorRaisesIt() {
        assertTrue(ServerVersionPolicy.isNewerThanTested("0.2.0", "0.1.0"))
        assertTrue(ServerVersionPolicy.isNewerThanTested("1.0.0", "0.9.9"))
        assertTrue(ServerVersionPolicy.isNewerThanTested("v1.2.3-rc.1", "1.1.0"))
        assertFalse(ServerVersionPolicy.isNewerThanTested("0.9.0", "1.0.0"))
    }

    @Test fun anUnreadableOrMissingVersionIsNotNewer() {
        assertFalse(ServerVersionPolicy.isNewerThanTested(null))
        assertFalse(ServerVersionPolicy.isNewerThanTested("dev"))
        assertFalse(ServerVersionPolicy.isNewerThanTested(""))
        assertFalse(ServerVersionPolicy.isNewerThanTested("2.0.0", "garbage"))
    }

    @Test fun theTestedVersionConstantIsReadable() {
        assertNotNull(ServerVersionPolicy.majorMinor(MAX_TESTED_SERVER_VERSION))
    }
}
