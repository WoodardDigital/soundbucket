package com.woodarddigital.soundbucket

import com.woodarddigital.soundbucket.auth.AuthNav
import com.woodarddigital.soundbucket.auth.LoginUiState
import com.woodarddigital.soundbucket.auth.LoginViewModel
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
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

@OptIn(ExperimentalCoroutinesApi::class)
class LoginViewModelTest {
    @get:Rule
    val tmp = TemporaryFolder()
    private lateinit var rig: Rig
    private lateinit var vm: LoginViewModel

    @Before
    fun setUp() {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        rig = Rig(tmp.root)
        vm = LoginViewModel(rig.auth, rig.settings)
    }

    @After
    fun tearDown() {
        rig.shutdown()
        Dispatchers.resetMain()
    }

    /** Waits (real time: the call runs on OkHttp threads) until a submit has finished. */
    private fun settled(): LoginUiState = runBlocking {
        withTimeout(5_000) { vm.state.first { !it.loading && (it.nav != null || it.error != null) } }
    }

    private fun fill() {
        vm.onUsername(" alice ")
        vm.onPassword("correct horse battery")
    }

    @Test
    fun submitIsDisabledUntilBothFieldsAreFilled() {
        assertFalse(vm.state.value.canSubmit)
        vm.onUsername("alice")
        assertFalse(vm.state.value.canSubmit)
        vm.onPassword("x")
        assertTrue(vm.state.value.canSubmit)
        vm.submit()
    }

    @Test
    fun signsInAsADeviceAndKeepsTheToken() {
        rig.server.enqueue(rig.json(200, Rig.SESSION))
        fill()
        vm.submit()
        val s = settled()
        assertEquals(AuthNav.Done(mfaSetupRequired = false), s.nav)
        assertNull(s.error)
        assertEquals("", s.password)
        assertEquals("tok-1", runBlocking { rig.tokens.token() })
        val req = rig.server.takeRequest()
        assertEquals("/api/auth/login", req.path)
        val body = req.body.readUtf8()
        assertTrue(body, body.contains("\"client\":\"device\""))
        assertTrue(body, body.contains("\"deviceName\":\"Pixel 9 (Android)\""))
        assertTrue(body, body.contains("\"username\":\"alice\""))
    }

    @Test
    fun aRestrictedSessionGoesToEnrolment() {
        rig.server.enqueue(rig.json(200, Rig.RESTRICTED))
        fill()
        vm.submit()
        assertEquals(AuthNav.Done(mfaSetupRequired = true), settled().nav)
        assertEquals("tok-r", runBlocking { rig.tokens.token() })
    }

    @Test
    fun twoFactorAccountsGetAChallengeAndNoToken() {
        rig.server.enqueue(rig.json(200, """{"mfaRequired":true,"challenge":"chal-9"}"""))
        fill()
        vm.submit()
        assertEquals(AuthNav.Mfa("chal-9"), settled().nav)
        assertNull(runBlocking { rig.tokens.token() })
    }

    @Test
    fun wrongCredentialsShowTheWebAppsSentence() {
        rig.server.enqueue(rig.json(401, """{"error":{"code":"invalid_credentials","message":"invalid credentials"}}"""))
        fill()
        vm.submit()
        val s = settled()
        assertEquals("Wrong username or password", s.error)
        assertNull(s.nav)
        assertEquals("correct horse battery", s.password) // kept so a typo can be fixed
        assertNull(runBlocking { rig.tokens.token() })
    }

    @Test
    fun rateLimitShowsTheWait() {
        rig.server.enqueue(
            rig.json(429, """{"error":{"code":"rate_limited","message":"slow"}}""").setHeader("Retry-After", "900"),
        )
        fill()
        vm.submit()
        assertEquals("Too many attempts. Try again in 15 minutes.", settled().error)
    }

    @Test
    fun unreachableServerIsReportedAsAConnectionProblem() {
        rig.shutdown()
        fill()
        vm.submit()
        assertEquals("Can't reach the server. Check your connection.", settled().error)
    }

    @Test
    fun editingClearsTheError() {
        rig.server.enqueue(rig.json(401, """{"error":{"code":"invalid_credentials","message":"x"}}"""))
        fill()
        vm.submit()
        settled()
        vm.onPassword("another")
        assertNull(vm.state.value.error)
    }

    @Test
    fun theStateNamesTheServerItSignsInTo() {
        val shown = runBlocking { withTimeout(5_000) { vm.state.first { it.server.isNotEmpty() } } }
        assertTrue(shown.server.startsWith("localhost") || shown.server.startsWith("127.0.0.1"))
        assertEquals("sb.example.com", com.woodarddigital.soundbucket.auth.serverLabel(okhttp3.HttpUrl.Companion.run { "https://sb.example.com/".toHttpUrl() }))
        assertEquals("10.0.2.2:8080/sb", com.woodarddigital.soundbucket.auth.serverLabel(okhttp3.HttpUrl.Companion.run { "http://10.0.2.2:8080/sb/".toHttpUrl() }))
    }
}
