package com.woodarddigital.soundbucket

import com.woodarddigital.soundbucket.core.data.LoginOutcome
import com.woodarddigital.soundbucket.core.network.ApiException
import com.woodarddigital.soundbucket.core.network.asBase
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class AuthRepositoryTest {
    @get:Rule
    val tmp = TemporaryFolder()
    private lateinit var rig: Rig

    @Before
    fun setUp() {
        rig = Rig(tmp.root)
    }

    @After
    fun tearDown() = rig.shutdown()

    @Test
    fun checkServerReadsVersionAndSetupStatusThenSavesTheServer() = runBlocking {
        rig.settings.clearServer()
        rig.server.enqueue(rig.json(200, """{"version":"0.9.1","node":"v24.1.0"}"""))
        rig.server.enqueue(rig.json(200, """{"setupRequired":true}"""))
        val r = rig.auth.checkServer(rig.server.url("/").toString().trimEnd('/'))
        assertEquals("0.9.1", r.version)
        assertTrue(r.setupRequired)
        assertEquals(r.baseUrl, rig.settings.currentServer()!!.asBase())
        assertEquals("/api/version", rig.server.takeRequest().path)
        assertEquals("/api/setup/status", rig.server.takeRequest().path)
    }

    @Test
    fun aServerThatIsNotSoundBucketIsRefusedAndNotSaved() = runBlocking {
        rig.settings.clearServer()
        rig.server.enqueue(rig.json(200, """{"hello":"world"}"""))
        val e = assertThrows(ApiException::class.java) { runBlocking { rig.auth.checkServer(rig.server.url("/").toString()) } }
        assertEquals("not_soundbucket_server", e.code)
        assertNull(rig.settings.currentServer())
    }

    @Test
    fun aBadAddressNeverReachesTheNetwork() {
        val e = assertThrows(ApiException::class.java) { runBlocking { rig.auth.checkServer("   ") } }
        assertEquals("invalid_server_url", e.code)
        assertEquals(0, rig.server.requestCount)
    }

    @Test
    fun setupStatusFailureDoesNotBlockTheServerCheck() = runBlocking {
        rig.server.enqueue(rig.json(200, """{"version":"1.0.0"}"""))
        rig.server.enqueue(rig.json(429, """{"error":{"code":"rate_limited","message":"x"}}"""))
        assertFalse(rig.auth.checkServer(rig.server.url("/").toString()).setupRequired)
    }

    @Test
    fun mfaLoginSendsExactlyOneOfCodeOrRecoveryCode() = runBlocking {
        rig.server.enqueue(rig.json(200, Rig.SESSION))
        rig.auth.loginMfa("chal", code = "123456")
        rig.server.enqueue(rig.json(200, Rig.SESSION))
        rig.auth.loginMfa("chal", recoveryCode = "abcd-efgh")
        val a = rig.server.takeRequest().body.readUtf8()
        val b = rig.server.takeRequest().body.readUtf8()
        assertTrue(a, a.contains("\"code\":\"123456\"") && !a.contains("recoveryCode"))
        assertTrue(b, b.contains("\"recoveryCode\":\"abcd-efgh\"") && !b.contains("\"code\""))
    }

    @Test
    fun signOutAlwaysForgetsTheTokenEvenWhenTheServerIsGone() = runBlocking {
        rig.tokens.save("t", 1)
        rig.shutdown()
        rig.auth.signOut()
        assertFalse(rig.auth.signedIn.first())
    }

    @Test
    fun acceptInviteStoresTheToken() = runBlocking {
        rig.server.enqueue(rig.json(201, Rig.SESSION))
        val r = rig.auth.acceptInvite(" code123 ", "alice", "a long enough password", null)
        assertEquals(LoginOutcome.SignedIn(false), r)
        assertEquals("tok-1", rig.tokens.token())
        assertEquals("/api/invites/code123/accept", rig.server.takeRequest().path)
    }

    @Test
    fun aResponseWithoutATokenIsAnError() {
        rig.server.enqueue(rig.json(200, """{"user":{"id":"u","username":"a","isAdmin":false,"totpEnabled":false},"mfaSetupRequired":false,"expiresAt":1}"""))
        val e = assertThrows(ApiException::class.java) { runBlocking { rig.auth.login("a", "b") } }
        assertEquals("missing_token", e.code)
    }

    @Test
    fun enrolmentCallsReturnSecretAndRecoveryCodes() = runBlocking {
        rig.tokens.save("tok-r", 1)
        rig.server.enqueue(rig.json(200, """{"secret":"JBSWY3DPEHPK3PXP","otpauthUri":"otpauth://totp/SoundBucket:alice?secret=JBSWY3DPEHPK3PXP"}"""))
        rig.server.enqueue(rig.json(200, """{"recoveryCodes":["a","b","c","d","e","f","g","h","i","j"]}"""))
        assertEquals("JBSWY3DPEHPK3PXP", rig.auth.totpBegin("pw").secret)
        assertEquals(10, rig.auth.totpConfirm(" 123456 ").size)
        val begin = rig.server.takeRequest()
        assertEquals("Bearer tok-r", begin.getHeader("Authorization"))
        assertEquals("/api/me/totp/begin", begin.path)
        assertTrue(rig.server.takeRequest().body.readUtf8().contains("\"code\":\"123456\""))
    }
}
