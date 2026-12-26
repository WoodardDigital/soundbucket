package com.woodarddigital.soundbucket.a5

import androidx.credentials.exceptions.CreateCredentialCancellationException
import androidx.credentials.exceptions.CreateCredentialNoCreateOptionException
import androidx.credentials.exceptions.CreateCredentialUnknownException
import androidx.credentials.exceptions.GetCredentialCancellationException
import androidx.credentials.exceptions.GetCredentialInterruptedException
import androidx.credentials.exceptions.GetCredentialProviderConfigurationException
import androidx.credentials.exceptions.GetCredentialUnknownException
import androidx.credentials.exceptions.NoCredentialException
import androidx.credentials.exceptions.domerrors.InvalidStateError
import androidx.credentials.exceptions.domerrors.NotAllowedError
import androidx.credentials.exceptions.domerrors.SecurityError
import androidx.credentials.exceptions.publickeycredential.CreatePublicKeyCredentialDomException
import androidx.credentials.exceptions.publickeycredential.GetPublicKeyCredentialDomException
import com.woodarddigital.soundbucket.account.AccountViewModel
import com.woodarddigital.soundbucket.account.TotpSheet
import com.woodarddigital.soundbucket.admin.AdminViewModel
import com.woodarddigital.soundbucket.auth.AuthNav
import com.woodarddigital.soundbucket.auth.LoginViewModel
import com.woodarddigital.soundbucket.auth.passkeyException
import com.woodarddigital.soundbucket.books.FakeNetwork
import com.woodarddigital.soundbucket.core.data.AppIdentity
import com.woodarddigital.soundbucket.core.data.MeSnapshot
import com.woodarddigital.soundbucket.core.data.PASSKEY_NOT_LISTED_TEXT
import com.woodarddigital.soundbucket.core.data.PASSKEY_NO_CREDENTIAL_TEXT
import com.woodarddigital.soundbucket.core.data.PASSKEY_NO_PROVIDER_TEXT
import com.woodarddigital.soundbucket.core.data.PasskeyAuthenticator
import com.woodarddigital.soundbucket.core.data.PasskeyException
import com.woodarddigital.soundbucket.core.data.PasskeyFailure
import com.woodarddigital.soundbucket.core.data.StepUpFactor
import com.woodarddigital.soundbucket.core.data.StepUpProof
import com.woodarddigital.soundbucket.core.model.MePasskeys
import com.woodarddigital.soundbucket.core.network.PASSKEY_NOT_SET_UP_TEXT
import com.woodarddigital.soundbucket.core.network.SessionEvent
import com.woodarddigital.soundbucket.core.network.SoundBucketJson
import com.woodarddigital.soundbucket.music.FakeMeRepository
import java.util.concurrent.CopyOnWriteArrayList
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/** A passkey provider that answers from fixtures (or fails as told) and records what it was asked. */
class FakePasskeyAuthenticator(override var isSupported: Boolean = true) : PasskeyAuthenticator {
    override val identity = AppIdentity("com.woodarddigital.soundbucket", listOf("AA:BB:CC"), "test")
    val created = CopyOnWriteArrayList<String>()
    val got = CopyOnWriteArrayList<String>()
    var onGet: () -> String = { AUTH_RESPONSE }
    var onCreate: () -> String = { REG_RESPONSE }

    override suspend fun create(requestJson: String): String {
        created += requestJson
        return onCreate()
    }

    override suspend fun get(requestJson: String): String {
        got += requestJson
        return onGet()
    }

    companion object {
        // Shapes from apps/server/test/helpers/soft-authenticator.ts (see core/model's passkeys fixture).
        const val AUTH_RESPONSE = """{"id":"PZd4kjSWJ6OeLpLakk7KiQ","rawId":"PZd4kjSWJ6OeLpLakk7KiQ","type":"public-key","authenticatorAttachment":"platform","clientExtensionResults":{},"response":{"clientDataJSON":"eyJ0eXBlIjoid2ViYXV0aG4uZ2V0In0","authenticatorData":"c60pKdzk-UqmQ_zBNiQycIha7x-50UaS-iU8-DcmcW0dAAAAAA","signature":"MEUCIGlqB_WKdcH7CDANOQg95Jf3fRGSpxTl7dYyFzIR8xBy","userHandle":"BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc"}}"""
        const val REG_RESPONSE = """{"id":"PZd4kjSWJ6OeLpLakk7KiQ","rawId":"PZd4kjSWJ6OeLpLakk7KiQ","type":"public-key","authenticatorAttachment":"platform","clientExtensionResults":{},"response":{"clientDataJSON":"eyJ0eXBlIjoid2ViYXV0aG4uY3JlYXRlIn0","attestationObject":"o2NmbXRkbm9uZWdhdHRTdG10oGhhdXRoRGF0YViU","transports":["internal","hybrid"]}}"""
    }
}

private fun options(rpId: String, ceremony: String) =
    """{"ceremony":"$ceremony","publicKey":{"rpId":"$rpId","challenge":"AYyE6_6cmW1tjOzNrUTyDYp-SDQIP2-ZwKIOupvfOHc","allowCredentials":[],"timeout":120000,"userVerification":"required"}}"""

private fun regOptions(rpId: String, ceremony: String) =
    """{"ceremony":"$ceremony","publicKey":{"challenge":"zwb9FbpWzQcMsJR6Tm07tJsCAcafDoWU76CubfGZACI","rp":{"name":"SoundBucket","id":"$rpId"},"user":{"id":"BwcH","name":"alice","displayName":"Alice"},"pubKeyCredParams":[{"alg":-8,"type":"public-key"},{"alg":-7,"type":"public-key"}],"timeout":120000,"attestation":"none","excludeCredentials":[],"authenticatorSelection":{"residentKey":"required","userVerification":"required","requireResidentKey":true}}}"""

private const val SESSION = """{"user":{"id":"u1","username":"alice","displayName":"Alice","isAdmin":false,"totpEnabled":false},"mfaSetupRequired":false,"expiresAt":1767225600000,"token":"tok-pk"}"""
private const val RESTRICTED = """{"user":{"id":"u1","username":"alice","isAdmin":true,"totpEnabled":false},"mfaSetupRequired":true,"expiresAt":1767225600000,"token":"tok-r"}"""
private const val VERSION_ON = """{"version":"0.9.0","passkeys":{"available":true,"rpId":"sb.example.com"}}"""
private const val INVALID_CHALLENGE = """{"error":{"code":"invalid_challenge","message":"x"}}"""
private const val LISTED = """[{"relation":["delegate_permission/common.handle_all_urls","delegate_permission/common.get_login_creds"],"target":{"namespace":"android_app","package_name":"com.woodarddigital.soundbucket","sha256_cert_fingerprints":["AA:BB:CC"]}}]"""
private const val INVALID_CREDENTIALS = """{"error":{"code":"invalid_credentials","message":"invalid credentials"}}"""

private fun row(id: String, name: String = "Phone", usable: Boolean = true) =
    """{"id":"$id","name":"$name","createdAt":1760000000000,"lastUsedAt":null,"synced":true,"deviceType":"multi_device","transports":["internal"],"usable":$usable,"rpId":"${if (usable) "sb.example.com" else "old.example.com"}"}"""

class PasskeyLoginTest {
    @get:Rule val tmp = TemporaryFolder()
    @get:Rule val main = EagerMainRule()
    private lateinit var t: A5Rig

    @After fun tearDown() = t.shutdown()

    private fun host() = t.rig.server.hostName

    private suspend fun vm(supported: Boolean = true, version: String = VERSION_ON): LoginViewModel {
        t = A5Rig(tmp.newFolder())
        t.passkeyAuth.isSupported = supported
        t.route("GET /api/version", body = version)
        return LoginViewModel(t.rig.auth, t.rig.settings, t.passkeys)
    }

    private suspend fun ready(): LoginViewModel = vm().also { it.state.await { s -> s.passkeyAvailable } }

    @Test fun signsInWithAPasskeyAsADeviceAndKeepsTheToken() = runBlocking {
        val vm = ready()
        t.route("POST /api/auth/passkey/options", body = options("sb.example.com", "c-1"))
        t.route("POST /api/auth/passkey/verify", body = SESSION)
        vm.signInWithPasskey()
        val s = vm.state.await { it.nav != null }
        assertEquals(AuthNav.Done(mfaSetupRequired = false), s.nav)
        assertNull(s.error)
        assertEquals("tok-pk", t.rig.tokens.token())
        // Credential Manager got the server's options unchanged.
        val sent = SoundBucketJson.parseToJsonElement(t.passkeyAuth.got.single())
        assertEquals(SoundBucketJson.parseToJsonElement(options("sb.example.com", "c-1")).jsonObject["publicKey"], sent)
        val body = SoundBucketJson.parseToJsonElement(t.requests("POST /api/auth/passkey/verify").single().body.readUtf8()).jsonObject
        assertEquals("c-1", body["ceremony"]!!.jsonPrimitive.content)
        assertEquals("device", body["client"]!!.jsonPrimitive.content)
        assertEquals("Pixel 9 (Android)", body["deviceName"]!!.jsonPrimitive.content)
        assertEquals(SoundBucketJson.parseToJsonElement(FakePasskeyAuthenticator.AUTH_RESPONSE), body["response"])
    }

    @Test fun aRestrictedSessionGoesToEnrolmentLikeAPasswordSignIn() = runBlocking {
        val vm = ready()
        t.route("POST /api/auth/passkey/options", body = options("sb.example.com", "c-1"))
        t.route("POST /api/auth/passkey/verify", body = RESTRICTED)
        vm.signInWithPasskey()
        assertEquals(AuthNav.Done(mfaSetupRequired = true), vm.state.await { it.nav != null }.nav)
    }

    @Test fun aCancelledSheetSaysNothingAndSendsNothing() = runBlocking {
        val vm = ready()
        t.route("POST /api/auth/passkey/options", body = options("sb.example.com", "c-1"))
        t.passkeyAuth.onGet = { throw PasskeyException(PasskeyFailure.Cancelled) }
        vm.signInWithPasskey()
        t.awaitCalls { t.passkeyAuth.got.size == 1 }
        val s = vm.state.await { !it.passkeyBusy }
        assertNull(s.error)
        assertNull(s.nav)
        assertTrue(t.requests("POST /api/auth/passkey/verify").isEmpty())
    }

    @Test fun anExpiredCeremonyFetchesNewOptionsOnTheNextTry() = runBlocking {
        val vm = ready()
        t.routeSequence("POST /api/auth/passkey/options", 200 to options("sb.example.com", "c-1"), 200 to options("sb.example.com", "c-2"))
        t.routeSequence("POST /api/auth/passkey/verify", 401 to INVALID_CHALLENGE, 200 to SESSION)
        vm.signInWithPasskey()
        assertEquals("That took too long. Try again.", vm.state.await { it.error != null && !it.passkeyBusy }.error)
        vm.signInWithPasskey()
        assertEquals(AuthNav.Done(false), vm.state.await { it.nav != null }.nav)
        val ceremonies = t.requests("POST /api/auth/passkey/verify").map {
            SoundBucketJson.parseToJsonElement(it.body.readUtf8()).jsonObject["ceremony"]!!.jsonPrimitive.content
        }
        assertEquals(listOf("c-1", "c-2"), ceremonies)
    }

    @Test fun aRefusedPasskeyNeverSignsOutTheSessionAlreadyOnThisDevice() = runBlocking {
        val vm = ready()
        t.rig.tokens.save("existing-token", 0)
        val events = CopyOnWriteArrayList<SessionEvent>()
        val watcher = CoroutineScope(Dispatchers.Default).launch { t.rig.events.events.collect { events += it } }
        t.route("POST /api/auth/passkey/options", body = options(host(), "c-1"))
        t.route("POST /api/auth/passkey/verify", 401, INVALID_CREDENTIALS)
        // The server lists this app: the refusal is about the passkey, not the app.
        t.route("GET /.well-known/assetlinks.json", body = LISTED)
        vm.signInWithPasskey()
        assertEquals(PASSKEY_NOT_SET_UP_TEXT, vm.state.await { it.error != null }.error)
        delay(100)
        watcher.cancel()
        assertEquals("existing-token", t.rig.tokens.token())
        assertTrue(events.isEmpty())
        // Public calls carry no token at all.
        assertNull(t.requests("POST /api/auth/passkey/verify").single().getHeader("Authorization"))
        assertNull(t.requests("POST /api/auth/passkey/options").single().getHeader("X-SB-Public-Call"))
    }

    @Test fun aServerWithoutThisAppsFingerprintIsNamedAsTheCause() = runBlocking {
        val vm = ready()
        t.route("POST /api/auth/passkey/options", body = options(host(), "c-1"))
        t.route("POST /api/auth/passkey/verify", 401, INVALID_CREDENTIALS)
        // No route: assetlinks.json answers 404 (SB_ANDROID_CERT_SHA256 unset).
        vm.signInWithPasskey()
        assertEquals(PASSKEY_NOT_LISTED_TEXT, vm.state.await { it.error != null }.error)
    }

    @Test fun phoneSideProblemsHaveTheirOwnSentences() = runBlocking {
        val vm = ready()
        t.route("POST /api/auth/passkey/options", body = options("sb.example.com", "c-1"))
        t.passkeyAuth.onGet = { throw PasskeyException(PasskeyFailure.NoCredential) }
        vm.signInWithPasskey()
        assertEquals(PASSKEY_NO_CREDENTIAL_TEXT, vm.state.await { it.error != null && !it.passkeyBusy }.error)
        t.passkeyAuth.onGet = { throw PasskeyException(PasskeyFailure.NoProvider) }
        vm.signInWithPasskey()
        assertEquals(PASSKEY_NO_PROVIDER_TEXT, vm.state.await { it.error == PASSKEY_NO_PROVIDER_TEXT }.error)
    }

    @Test fun theButtonStaysHiddenWhenTheServerHasNoPasskeys() = runBlocking {
        for (version in listOf("""{"version":"0.8.0"}""", """{"version":"0.9.0","passkeys":{"available":false,"rpId":null}}""")) {
            val vm = vm(version = version)
            t.awaitCalls { t.requests("GET /api/version").isNotEmpty() }
            delay(200)
            assertFalse(vm.state.value.passkeyAvailable)
            vm.signInWithPasskey() // ignored
            delay(100)
            assertTrue(t.requests("POST /api/auth/passkey/options").isEmpty())
            t.shutdown()
        }
        t = A5Rig(tmp.newFolder()) // for tearDown
    }

    @Test fun beforeAndroid14TheServerIsNotEvenAsked() = runBlocking {
        val vm = vm(supported = false)
        delay(300)
        assertFalse(vm.state.value.passkeyAvailable)
        assertTrue(t.requests("GET /api/version").isEmpty())
        vm.signInWithPasskey()
        delay(100)
        assertTrue(t.passkeyAuth.got.isEmpty())
    }
}

class PasskeyAccountTest {
    @get:Rule val tmp = TemporaryFolder()
    @get:Rule val main = EagerMainRule()
    private lateinit var t: A5Rig

    @After fun tearDown() = t.shutdown()

    private suspend fun vm(count: Int = 1, available: Boolean = true, totp: Boolean = false, list: String? = null, supported: Boolean = true): AccountViewModel {
        val snap = MeSnapshot(
            user = A5Rig.user(false, totp),
            passkeys = MePasskeys(available, if (available) "sb.example.com" else null, null, if (available) null else "public_url_is_ip", count, 10),
        )
        t = A5Rig(tmp.newFolder(), FakeMeRepository(snap))
        t.passkeyAuth.isSupported = supported
        t.route("GET /api/me/sessions", body = """{"sessions":[]}""")
        t.route("GET /api/me/passkeys", body = list ?: """{"passkeys":[${(1..count).joinToString(",") { row("p$it", "Key $it") }}],"max":10}""")
        return AccountViewModel(t.account, t.rig.auth, t.me, FakeNetwork(true), t.passkeys)
    }

    @Test fun theListLoadsIncludingRowsForAnotherHost() = runBlocking {
        val vm = vm(list = """{"passkeys":[${row("p1", "Laptop")},${row("p2", "Old key", usable = false)}],"max":10}""")
        val s = vm.state.await { it.passkeys != null }
        assertTrue(s.showPasskeys && s.passkeysUsable && s.canProveWithPasskey)
        assertEquals(listOf("Laptop", "Old key"), s.passkeys!!.map { it.name })
        assertFalse(s.passkeys!![1].usable)
    }

    @Test fun addingAsksForThePasswordThenMakesAndNamesThePasskey() = runBlocking {
        val vm = vm(count = 0)
        vm.state.await { it.passkeys != null }
        t.routeSequence(
            "POST /api/me/passkeys/options",
            403 to """{"error":{"code":"step_up_required","message":"x","factors":["password"]}}""",
            200 to regOptions("sb.example.com", "r-1"),
        )
        t.route("POST /api/me/passkeys", 201, """{"passkey":${row("p9", "This device")}}""")
        vm.addPasskey()
        val prompt = vm.state.await { it.stepUp != null }.stepUp!!
        assertFalse(prompt.passkey) // no passkey yet, so none offered
        vm.answerStepUp(StepUpProof.Password("my-password"))
        val s = vm.state.await { it.addedPasskey != null }
        assertEquals("p9", s.addedPasskey!!.id)
        assertEquals(listOf("p9"), s.passkeys!!.map { it.id })
        assertEquals("""{"currentPassword":"my-password"}""", t.requests("POST /api/me/passkeys/options").last().body.readUtf8())
        val reg = SoundBucketJson.parseToJsonElement(t.requests("POST /api/me/passkeys").single().body.readUtf8()).jsonObject
        assertEquals("r-1", reg["ceremony"]!!.jsonPrimitive.content)
        assertEquals("This device", reg["name"]!!.jsonPrimitive.content) // platform passkey
        assertEquals(SoundBucketJson.parseToJsonElement(FakePasskeyAuthenticator.REG_RESPONSE), reg["response"])
        // The creation options went to Credential Manager unchanged.
        assertEquals(SoundBucketJson.parseToJsonElement(regOptions("sb.example.com", "r-1")).jsonObject["publicKey"], SoundBucketJson.parseToJsonElement(t.passkeyAuth.created.single()))
    }

    @Test fun anExistingPasskeyCanConfirmAddingAnother() = runBlocking {
        val vm = vm(count = 1)
        vm.state.await { it.passkeys != null }
        t.routeSequence(
            "POST /api/me/passkeys/options",
            403 to """{"error":{"code":"step_up_required","message":"x","factors":["password","passkey"]}}""",
            200 to regOptions("sb.example.com", "r-2"),
        )
        t.route("POST /api/me/passkeys/step-up", body = options("sb.example.com", "s-1"))
        t.route("POST /api/me/passkeys", 201, """{"passkey":${row("p2")}}""")
        vm.addPasskey()
        val prompt = vm.state.await { it.stepUp != null }.stepUp!!
        assertTrue(prompt.passkey)
        assertTrue(StepUpFactor.Passkey in prompt.factors)
        vm.useStepUpPasskey()
        vm.state.await { it.addedPasskey != null }
        val body = SoundBucketJson.parseToJsonElement(t.requests("POST /api/me/passkeys/options").last().body.readUtf8()).jsonObject
        assertEquals(setOf("passkey"), body.keys)
        assertEquals("s-1", body["passkey"]!!.jsonObject["ceremony"]!!.jsonPrimitive.content)
    }

    @Test fun aCancelledCreateSaysNothing() = runBlocking {
        val vm = vm(count = 0)
        vm.state.await { it.passkeys != null }
        t.routeSequence("POST /api/me/passkeys/options", 403 to """{"error":{"code":"step_up_required","message":"x","factors":["password"]}}""", 200 to regOptions("sb.example.com", "r-1"))
        t.passkeyAuth.onCreate = { throw PasskeyException(PasskeyFailure.Cancelled) }
        vm.addPasskey()
        vm.state.await { it.stepUp != null }
        vm.answerStepUp(StepUpProof.Password("pw"))
        t.awaitCalls { t.passkeyAuth.created.size == 1 }
        val s = vm.state.await { !it.busy && it.stepUp == null }
        assertNull(s.passkeyError)
        assertTrue(t.requests("POST /api/me/passkeys").isEmpty())
    }

    @Test fun renameAndRemoveUpdateTheList() = runBlocking {
        val vm = vm(count = 2)
        vm.state.await { it.passkeys?.size == 2 }
        t.route("PATCH /api/me/passkeys/p1", body = """{"passkey":${row("p1", "Pixel")}}""")
        vm.renamePasskey("p1", "  Pixel ")
        assertEquals("Pixel", vm.state.await { it.passkeys?.first()?.name == "Pixel" }.passkeys!!.first().name)
        assertEquals("""{"name":"Pixel"}""", t.requests("PATCH /api/me/passkeys/p1").single().body.readUtf8())
        t.route("DELETE /api/me/passkeys/p2", body = """{"ok":true}""")
        vm.removePasskey("p2")
        assertEquals(listOf("p1"), vm.state.await { it.passkeys?.size == 1 }.passkeys!!.map { it.id })
    }

    @Test fun atTheLimitNothingIsAsked() = runBlocking {
        val vm = vm(count = 10)
        val s = vm.state.await { it.passkeys?.size == 10 }
        assertTrue(s.passkeyLimitReached)
        vm.addPasskey()
        delay(200)
        assertTrue(t.requests("POST /api/me/passkeys/options").isEmpty())
        assertNull(vm.state.value.stepUp)
    }

    @Test fun offOnTheServerOrBeforeAndroid14() = runBlocking {
        val off = vm(count = 1, available = false)
        val s = off.state.await { it.passkeys != null }
        assertTrue(s.showPasskeys) // the list stays, so old rows can be removed
        assertFalse(s.passkeysUsable)
        assertFalse(s.canProveWithPasskey)
        assertEquals("public_url_is_ip", s.passkeyServer?.reason)
        t.shutdown()

        val old = vm(count = 1, supported = false)
        delay(300)
        assertFalse(old.state.value.showPasskeys)
        assertTrue(t.requests("GET /api/me/passkeys").isEmpty())
    }

    @Test fun accountActionsTakeAPasskeyInPlaceOfThePassword() = runBlocking {
        val vm = vm(count = 1, totp = true)
        vm.state.await { it.passkeys != null }
        t.routeSequence("POST /api/me/passkeys/step-up", 200 to options("sb.example.com", "s-1"), 200 to options("sb.example.com", "s-2"), 200 to options("sb.example.com", "s-3"))
        t.route("POST /api/me/password", body = """{"ok":true}""")
        vm.changePasswordWithPasskey("a-new-password-1", "a-new-password-1")
        assertTrue(vm.state.await { it.passwordChanged }.passwordChanged)
        val pw = SoundBucketJson.parseToJsonElement(t.requests("POST /api/me/password").single().body.readUtf8()).jsonObject
        assertEquals(setOf("newPassword", "passkey"), pw.keys)
        assertEquals("s-1", pw["passkey"]!!.jsonObject["ceremony"]!!.jsonPrimitive.content)

        t.route("POST /api/me/totp/disable", body = """{"ok":true}""")
        vm.disableTotpWithPasskey()
        vm.state.await { it.message == "Two-factor is off." }
        assertEquals(setOf("passkey"), SoundBucketJson.parseToJsonElement(t.requests("POST /api/me/totp/disable").single().body.readUtf8()).jsonObject.keys)

        t.route("POST /api/me/recovery-codes", body = """{"recoveryCodes":["a-1"]}""")
        vm.regenerateCodesWithPasskey()
        assertTrue(vm.state.await { it.sheet is TotpSheet.Codes }.sheet is TotpSheet.Codes)
        val codes = SoundBucketJson.parseToJsonElement(t.requests("POST /api/me/recovery-codes").single().body.readUtf8()).jsonObject
        assertEquals("s-3", codes["passkey"]!!.jsonObject["ceremony"]!!.jsonPrimitive.content)
    }

    @Test fun aRefusedPasskeyProofSaysSo() = runBlocking {
        val vm = vm(count = 1)
        vm.state.await { it.passkeys != null }
        t.route("POST /api/me/passkeys/step-up", body = options(t.rig.server.hostName, "s-1"))
        t.route("POST /api/me/password", 403, """{"error":{"code":"invalid_passkey","message":"x"}}""")
        t.route("GET /.well-known/assetlinks.json", body = LISTED)
        vm.changePasswordWithPasskey("a-new-password-1", "a-new-password-1")
        // The server lists this app, so the refusal is about the passkey itself.
        assertEquals("That passkey didn't work. Try again, or use your password.", vm.state.await { it.error != null }.error)
    }
}

class PasskeyAdminTest {
    @get:Rule val tmp = TemporaryFolder()
    @get:Rule val main = EagerMainRule()
    private lateinit var t: A5Rig

    @After fun tearDown() = t.shutdown()

    private val bob = """{"id":"u2","username":"bob","displayName":"Bob","isAdmin":false,"disabled":false,"totpEnabled":false,"createdAt":1,"passkeyCount":2}"""

    private suspend fun start(): AdminViewModel {
        t = A5Rig(tmp.newFolder())
        t.route("GET /api/admin/users", body = """{"users":[$bob]}""")
        t.route("GET /api/admin/libraries", body = """{"libraries":[]}""")
        t.route("GET /api/admin/invites", body = """{"invites":[]}""")
        t.route("GET /api/libraries", body = """{"libraries":[]}""")
        t.route("GET /api/admin/uploads", body = """{"readOnly":false,"enabled":true,"lifecycle":"none","uploads":[]}""")
        t.route("GET /api/admin/lidarr", 404, """{"error":{"code":"not_found","message":"x"}}""")
        t.route("GET /api/admin/users/u2/passkeys", body = """{"passkeys":[${row("p1", "Phone")},${row("p2", "Key")}]}""")
        return AdminViewModel(t.admin, t.me, t.passkeys).also { it.state.await { s -> s.overview != null } }
    }

    @Test fun listRemoveOneAndRemoveAll() = runBlocking {
        val vm = start()
        assertEquals(2, vm.state.value.overview!!.users.single().passkeyCount)
        vm.selectUser("u2")
        vm.showPasskeys("u2")
        assertEquals(listOf("p1", "p2"), vm.state.await { it.passkeys?.passkeys != null }.passkeys!!.passkeys!!.map { it.id })

        t.route("DELETE /api/admin/users/u2/passkeys/p1", body = """{"ok":true}""")
        vm.removePasskey("u2", "p1")
        val afterOne = vm.state.await { it.passkeys?.passkeys?.size == 1 }
        assertEquals(1, afterOne.overview!!.users.single().passkeyCount)

        t.route("DELETE /api/admin/users/u2/passkeys", body = """{"removed":1}""")
        vm.removeAllPasskeys("u2")
        val afterAll = vm.state.await { it.passkeys?.passkeys?.isEmpty() == true }
        assertEquals(0, afterAll.overview!!.users.single().passkeyCount)
        assertEquals("Removed 1 passkey.", afterAll.message)
        assertEquals(1, t.requests("DELETE /api/admin/users/u2/passkeys").size)
    }

    @Test fun theResetLinkSaysPasskeysStayAndAPasskeyCanConfirmIt() = runBlocking {
        val vm = start()
        t.routeSequence(
            "POST /api/admin/users/u2/password-reset",
            403 to """{"error":{"code":"step_up_required","message":"x","factors":["password","passkey"]}}""",
            200 to """{"code":"tok1","expiresAt":9}""",
        )
        t.route("POST /api/me/passkeys/step-up", body = options("sb.example.com", "s-9"))
        vm.resetPassword("u2")
        assertTrue(vm.state.await { it.stepUp != null }.stepUp!!.passkey)
        vm.useStepUpPasskey()
        val link = vm.state.await { it.link != null }.link!!
        assertTrue(link.note, link.note.endsWith("This does not remove their 2 passkeys."))
        val body = SoundBucketJson.parseToJsonElement(t.requests("POST /api/admin/users/u2/password-reset").last().body.readUtf8()).jsonObject
        assertEquals(setOf("passkey"), body.keys)
        assertEquals("s-9", (body["passkey"] as JsonObject)["ceremony"]!!.jsonPrimitive.content)
    }
}

/** What Credential Manager throws, mapped to what the screens say. */
class PasskeyExceptionMappingTest {
    @Test fun eachProviderFailureHasItsMeaning() {
        assertEquals(PasskeyFailure.Cancelled, passkeyException(GetCredentialCancellationException()).failure)
        assertEquals(PasskeyFailure.Cancelled, passkeyException(CreateCredentialCancellationException()).failure)
        assertEquals(PasskeyFailure.Cancelled, passkeyException(GetPublicKeyCredentialDomException(NotAllowedError())).failure)
        assertEquals(PasskeyFailure.NoCredential, passkeyException(NoCredentialException()).failure)
        assertEquals(PasskeyFailure.NoProvider, passkeyException(GetCredentialProviderConfigurationException()).failure)
        assertEquals(PasskeyFailure.NoProvider, passkeyException(CreateCredentialNoCreateOptionException()).failure)
        assertEquals(PasskeyFailure.AlreadyRegistered, passkeyException(CreatePublicKeyCredentialDomException(InvalidStateError())).failure)
        assertEquals(PasskeyFailure.NotAssociated, passkeyException(GetPublicKeyCredentialDomException(SecurityError())).failure)
        assertEquals(PasskeyFailure.NotAssociated, passkeyException(CreateCredentialUnknownException("RP ID cannot be validated.")).failure)
        assertEquals(PasskeyFailure.Interrupted, passkeyException(GetCredentialInterruptedException()).failure)
        val other = passkeyException(GetCredentialUnknownException("something else"))
        assertEquals(PasskeyFailure.Failed, other.failure)
        assertEquals(androidx.credentials.exceptions.GetCredentialUnknownException().type, other.type)
        assertEquals("java.lang.IllegalStateException", passkeyException(IllegalStateException("x")).type)
        assertEquals(PasskeyFailure.Failed, passkeyException(IllegalStateException("no service")).failure)
    }
}

/** Waits (real time) until the rig has seen what [done] checks. */
suspend fun A5Rig.awaitCalls(done: () -> Boolean) {
    kotlinx.coroutines.withTimeout(10_000) { while (!done()) delay(20) }
}
