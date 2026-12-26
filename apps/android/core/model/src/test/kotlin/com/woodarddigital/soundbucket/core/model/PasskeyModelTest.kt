package com.woodarddigital.soundbucket.core.model

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Passkey wire types against real shapes from the server's software authenticator (resources/passkeys). */
class PasskeyModelTest {
    // The app's settings (SoundBucketJson): lenient on read, defaults written, nulls left out.
    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true; explicitNulls = false }
    private val fixtures: JsonObject = json.parseToJsonElement(
        checkNotNull(javaClass.getResource("/passkeys/soft-authenticator.json")).readText(),
    ).jsonObject

    private fun fixture(name: String) = fixtures.getValue(name).jsonObject

    @Test
    fun optionsKeepThePublicKeyJsonExactlyAsTheServerSentIt() {
        for (name in listOf("registrationOptions", "authenticationOptions")) {
            val body = """{"ceremony":"c-1","publicKey":${fixture(name)}}"""
            val r = json.decodeFromString(PasskeyOptionsResponse.serializer(), body)
            assertEquals("c-1", r.ceremony)
            // What goes to Credential Manager is the server's JSON, unchanged.
            assertEquals(fixture(name), json.parseToJsonElement(r.publicKey.toString()))
        }
        val reg = json.decodeFromString(PasskeyOptionsResponse.serializer(), """{"ceremony":"c","publicKey":${fixture("registrationOptions")}}""")
        assertEquals("sb.example.com", reg.publicKey.getValue("rp").jsonObject.getValue("id").jsonPrimitive.content)
        assertFalse(reg.toString().contains("challenge")) // never logged
    }

    @Test
    fun loginRequestCarriesTheAssertionUnchangedAsADevice() {
        val response = fixture("authenticationResponse")
        val s = json.encodeToString(PasskeyLoginRequest.serializer(), PasskeyLoginRequest("c-2", response, deviceName = "Pixel 9 (Android)"))
        val back = json.parseToJsonElement(s).jsonObject
        assertEquals("c-2", back.getValue("ceremony").jsonPrimitive.content)
        assertEquals("device", back.getValue("client").jsonPrimitive.content)
        assertEquals("Pixel 9 (Android)", back.getValue("deviceName").jsonPrimitive.content)
        assertEquals(response, back.getValue("response"))
    }

    @Test
    fun registerRequestCarriesTheAttestationAndAnOptionalName() {
        val response = fixture("registrationResponse")
        val named = json.parseToJsonElement(json.encodeToString(PasskeyRegisterRequest.serializer(), PasskeyRegisterRequest("c", response, "This device"))).jsonObject
        assertEquals(response, named.getValue("response"))
        assertEquals("This device", named.getValue("name").jsonPrimitive.content)
        val unnamed = json.parseToJsonElement(json.encodeToString(PasskeyRegisterRequest.serializer(), PasskeyRegisterRequest("c", response))).jsonObject
        assertFalse("name" in unnamed)
    }

    @Test
    fun stepUpFieldsSendOnlyThePasskeyProof() {
        val proof = PasskeyProofBody("c-3", fixture("authenticationResponse"))
        val s = json.parseToJsonElement(json.encodeToString(StepUpFields.serializer(), StepUpFields(passkey = proof))).jsonObject
        assertEquals(setOf("passkey"), s.keys)
        assertEquals("c-3", s.getValue("passkey").jsonObject.getValue("ceremony").jsonPrimitive.content)
        assertEquals("{}", json.encodeToString(StepUpFields.serializer(), StepUpFields()))
        // Account actions: the passkey in place of the password.
        val change = json.parseToJsonElement(json.encodeToString(ChangePasswordRequest.serializer(), ChangePasswordRequest(null, "new-password-1234", proof))).jsonObject
        assertEquals(setOf("newPassword", "passkey"), change.keys)
        val disable = json.parseToJsonElement(json.encodeToString(TotpDisableRequest.serializer(), TotpDisableRequest(passkey = proof))).jsonObject
        assertEquals(setOf("passkey"), disable.keys)
        assertFalse(proof.toString().contains("c-3"))
    }

    @Test
    fun capabilityFieldsParseAndAreOptionalForOlderServers() {
        val v = json.decodeFromString(ServerVersion.serializer(), """{"version":"0.9.0","passkeys":{"available":true,"rpId":"sb.example.com"}}""")
        assertTrue(v.passkeys!!.available)
        assertEquals("sb.example.com", v.passkeys!!.rpId)
        assertNull(json.decodeFromString(ServerVersion.serializer(), """{"version":"0.8.0"}""").passkeys)
        val off = json.decodeFromString(ServerVersion.serializer(), """{"version":"0.9.0","passkeys":{"available":false,"rpId":null}}""")
        assertFalse(off.passkeys!!.available)

        val me = json.decodeFromString(
            MeResponse.serializer(),
            """{"id":"u1","username":"a","passkeys":{"available":false,"rpId":null,"origin":null,"reason":"public_url_is_ip","count":2,"max":10}}""",
        )
        assertEquals("public_url_is_ip", me.passkeys!!.reason)
        assertEquals(2, me.passkeys!!.count)
        assertNull(json.decodeFromString(MeResponse.serializer(), """{"id":"u1","username":"a"}""").passkeys)

        val user = json.decodeFromString(AdminUser.serializer(), """{"id":"u2","username":"bob","passkeyCount":3}""")
        assertEquals(3, user.passkeyCount)
        assertNull(json.decodeFromString(AdminUser.serializer(), """{"id":"u2","username":"bob"}""").passkeyCount)
    }

    @Test
    fun passkeyViewsParseIncludingRowsMadeForAnotherHost() {
        val body = """{"passkeys":[
            {"id":"p1","name":"Laptop","createdAt":1798000000000,"lastUsedAt":null,"synced":true,"deviceType":"multi_device","transports":["internal","hybrid"],"usable":true,"rpId":"sb.example.com"},
            {"id":"p2","name":"Old key","createdAt":1700000000000,"lastUsedAt":1700000100000,"synced":false,"deviceType":"single_device","transports":["usb"],"usable":false,"rpId":"old.example.com"}
        ],"max":10}"""
        val r = json.decodeFromString(PasskeysListResponse.serializer(), body)
        assertEquals(10, r.max)
        assertEquals(listOf("p1", "p2"), r.passkeys.map { it.id })
        assertNull(r.passkeys[0].lastUsedAt)
        assertFalse(r.passkeys[1].usable)
        assertEquals("old.example.com", r.passkeys[1].rpId)
        assertEquals(2, json.decodeFromString(AdminPasskeysRemoved.serializer(), """{"removed":2}""").removed)
    }
}
