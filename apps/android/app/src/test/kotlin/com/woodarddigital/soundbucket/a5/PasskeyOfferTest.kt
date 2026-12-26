package com.woodarddigital.soundbucket.a5

import androidx.lifecycle.SavedStateHandle
import com.woodarddigital.soundbucket.auth.AuthNav
import com.woodarddigital.soundbucket.auth.InviteViewModel
import com.woodarddigital.soundbucket.auth.SetupViewModel
import com.woodarddigital.soundbucket.core.network.SoundBucketJson
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

private const val OFFER_SESSION = """{"user":{"id":"u1","username":"alice","displayName":"Alice","isAdmin":true,"totpEnabled":false},"mfaSetupRequired":false,"expiresAt":1767225600000,"token":"tok-new"}"""
private const val OFFER_RESTRICTED = """{"user":{"id":"u1","username":"alice","isAdmin":true,"totpEnabled":false},"mfaSetupRequired":true,"expiresAt":1767225600000,"token":"tok-r"}"""
private const val OFFER_VERSION_ON = """{"version":"0.9.0","passkeys":{"available":true,"rpId":"sb.example.com"}}"""
private const val OFFER_VERSION_OFF = """{"version":"0.9.0","passkeys":{"available":false,"reason":"public_url_is_ip"}}"""
private const val OFFER_REG_OPTIONS = """{"ceremony":"r-1","publicKey":{"challenge":"zwb9FbpWzQcMsJR6Tm07tJsCAcafDoWU76CubfGZACI","rp":{"name":"SoundBucket","id":"sb.example.com"},"user":{"id":"BwcH","name":"alice","displayName":"Alice"},"pubKeyCredParams":[{"alg":-7,"type":"public-key"}],"timeout":120000,"attestation":"none","excludeCredentials":[]}}"""
private const val OFFER_ROW = """{"id":"p1","name":"This device","createdAt":1760000000000,"lastUsedAt":null,"synced":true,"deviceType":"multi_device","transports":["internal"],"usable":true,"rpId":"sb.example.com"}"""

/** The one-time "Add a passkey" offer after first-run setup and after accepting an invite. */
class PasskeyOfferTest {
    @get:Rule val tmp = TemporaryFolder()
    @get:Rule val main = EagerMainRule()
    private lateinit var t: A5Rig

    @After fun tearDown() = t.shutdown()

    private fun rig(supported: Boolean = true, version: String = OFFER_VERSION_ON, session: String = OFFER_SESSION) {
        t = A5Rig(tmp.newFolder())
        t.passkeyAuth.isSupported = supported
        t.route("GET /api/version", body = version)
        t.route("POST /api/setup", 201, session)
        t.route("POST /api/invites/code123/accept", 201, session)
        t.route("POST /api/me/passkeys/options", body = OFFER_REG_OPTIONS)
        t.route("POST /api/me/passkeys", 201, """{"passkey":$OFFER_ROW}""")
    }

    private fun setup(): SetupViewModel = SetupViewModel(t.rig.auth, t.passkeys).also {
        it.onToken("tok"); it.onUsername("alice"); it.onPassword("a-long-password-1")
    }

    @Test fun setupOffersAPasskeyAndAddsItWithThePasswordAsTheProof() = runBlocking {
        rig()
        val vm = setup()
        vm.submit()
        vm.offer.await { it != null }
        assertNull(vm.state.value.done) // held back until the offer is over
        assertEquals("", vm.state.value.password)
        vm.addPasskey()
        val added = vm.offer.await { it?.addedName != null }
        assertEquals("This device", added!!.addedName)
        val body = SoundBucketJson.parseToJsonElement(t.requests("POST /api/me/passkeys/options").single().body.readUtf8()).jsonObject
        assertEquals("a-long-password-1", body["currentPassword"]!!.jsonPrimitive.content)
        assertEquals(1, t.passkeyAuth.created.size)
        vm.offerDone()
        assertEquals(AuthNav.Done(false), vm.state.await { it.done != null }.done)
        assertNull(vm.offer.value)
    }

    @Test fun notNowSkipsStraightOn() = runBlocking {
        rig()
        val vm = setup()
        vm.submit()
        vm.offer.await { it != null }
        vm.offerDone()
        assertEquals(AuthNav.Done(false), vm.state.await { it.done != null }.done)
        assertTrue(t.requests("POST /api/me/passkeys/options").isEmpty())
    }

    @Test fun aCancelledSheetKeepsTheOfferOpenWithoutAMessage() = runBlocking {
        rig()
        t.passkeyAuth.onCreate = { throw com.woodarddigital.soundbucket.core.data.PasskeyException(com.woodarddigital.soundbucket.core.data.PasskeyFailure.Cancelled, "x") }
        val vm = setup()
        vm.submit()
        vm.offer.await { it != null }
        vm.addPasskey()
        val ui = vm.offer.await { it != null && !it.busy && t.passkeyAuth.created.isNotEmpty() }
        assertNull(ui!!.error)
        assertNull(ui.addedName)
        assertNull(vm.state.value.done)
    }

    @Test fun noOfferBeforeAndroid14() = runBlocking {
        rig(supported = false)
        val vm = setup()
        vm.submit()
        assertEquals(AuthNav.Done(false), vm.state.await { it.done != null }.done)
        assertNull(vm.offer.value)
    }

    @Test fun noOfferWhenTheServerHasPasskeysOff() = runBlocking {
        rig(version = OFFER_VERSION_OFF)
        val vm = setup()
        vm.submit()
        assertEquals(AuthNav.Done(false), vm.state.await { it.done != null }.done)
        assertNull(vm.offer.value)
    }

    @Test fun noOfferWhenTheSessionIsRestrictedToTwoFactorSetup() = runBlocking {
        rig(session = OFFER_RESTRICTED)
        val vm = setup()
        vm.submit()
        assertEquals(AuthNav.Done(true), vm.state.await { it.done != null }.done)
        assertNull(vm.offer.value)
        assertTrue(t.requests("GET /api/version").isEmpty())
    }

    @Test fun anAcceptedInviteGetsTheSameOffer() = runBlocking {
        rig()
        val vm = InviteViewModel(t.rig.auth, SavedStateHandle(mapOf<String, Any?>("code" to null)), t.passkeys)
        t.route("GET /api/invites/code123", body = """{"valid":true}""")
        vm.onCodeInput("code123")
        vm.checkCode()
        vm.state.await { it.validCode != null && !it.loading }
        vm.onUsername("alice"); vm.onPassword("a-long-password-1")
        vm.accept()
        assertNotNull(vm.offer.await { it != null })
        vm.addPasskey()
        vm.offer.await { it?.addedName != null }
        vm.offerDone()
        assertEquals(AuthNav.Done(false), vm.state.await { it.done != null }.done)
    }
}
