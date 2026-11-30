package com.woodarddigital.soundbucket.core.model

import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AuthModelTest {
    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true }

    @Test
    fun parsesSessionResponse() {
        val body = """{"user":{"id":"u1","username":"alice","displayName":null,"isAdmin":true,"totpEnabled":false},
            "mfaSetupRequired":true,"expiresAt":1767225600000,"token":"tok"}"""
        val r = json.decodeFromString<LoginResponse>(body)
        assertTrue(r.mfaSetupRequired)
        assertEquals("tok", r.toSession()?.token)
        assertNull(r.user?.displayName)
    }

    @Test
    fun parsesMfaChallenge() {
        val r = json.decodeFromString<LoginResponse>("""{"mfaRequired":true,"challenge":"abc"}""")
        assertTrue(r.mfaRequired)
        assertEquals("abc", r.challenge)
        assertNull(r.toSession())
    }

    @Test
    fun loginRequestAlwaysSendsClientDevice() {
        val s = json.encodeToString(LoginRequest.serializer(), LoginRequest("a", "b", deviceName = "Pixel (Android)"))
        assertTrue(s.contains("\"client\":\"device\""))
        assertTrue(s.contains("\"deviceName\":\"Pixel (Android)\""))
    }

    @Test
    fun parsesMeWithUnknownFields() {
        val body = """{"id":"u1","username":"a","displayName":"A","isAdmin":false,"totpEnabled":true,
            "mfaSetupRequired":false,"libraries":[{"id":"l","name":"Books","kind":"book","role":"listener","canDownload":true,"storageType":"s3"}],
            "preferences":{"theme":"classic","classicScheme":"dark"},"quota":null}"""
        val me = json.decodeFromString<MeResponse>(body)
        assertEquals("classic", me.preferences?.theme)
        assertEquals(1, me.libraries.size)
    }
}
