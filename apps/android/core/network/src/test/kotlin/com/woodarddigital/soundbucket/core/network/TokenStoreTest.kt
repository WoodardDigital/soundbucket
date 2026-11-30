package com.woodarddigital.soundbucket.core.network

import java.io.File
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class TokenStoreTest {
    @get:Rule
    val tmp = TemporaryFolder()

    private fun file() = File(tmp.root, "session.preferences_pb")

    @Test
    fun savedTokenSurvivesANewStoreOverTheSameFile() = runBlocking {
        val cipher = testCipher()
        DataStoreTokenStore(testDataStore(file()), cipher).save("secret-token", 123L)
        val reopened = DataStoreTokenStore(testDataStore(File(tmp.root, "copy.preferences_pb").also { file().copyTo(it) }), cipher)
        assertEquals("secret-token", reopened.token())
        assertEquals("secret-token", reopened.tokenBlocking())
        assertTrue(reopened.hasToken.first())
    }

    @Test
    fun tokenIsNotWrittenInThePlain() = runBlocking {
        DataStoreTokenStore(testDataStore(file()), testCipher()).save("secret-token", 1L)
        assertFalse(String(file().readBytes(), Charsets.ISO_8859_1).contains("secret-token"))
    }

    @Test
    fun clearRemovesTheTokenEverywhere() = runBlocking {
        val store = DataStoreTokenStore(testDataStore(file()), testCipher())
        store.save("t", 1L)
        store.clear()
        assertNull(store.token())
        assertNull(store.tokenBlocking())
        assertFalse(store.hasToken.first())
    }

    @Test
    fun aTokenSealedWithAnotherKeyReadsAsNoToken() = runBlocking {
        DataStoreTokenStore(testDataStore(file()), testCipher()).save("t", 1L)
        val other = DataStoreTokenStore(testDataStore(File(tmp.root, "copy.preferences_pb").also { file().copyTo(it) }), testCipher())
        assertNull(other.token())
        assertFalse(other.hasToken.first())
    }

    @Test
    fun deviceIdIsCreatedOnceAndKept() = runBlocking {
        val f = File(tmp.root, "settings.preferences_pb")
        val first = ClientSettings(testDataStore(f)).deviceId()
        assertEquals(first, ClientSettings(testDataStore(File(tmp.root, "s2.preferences_pb").also { f.copyTo(it) })).deviceId())
        assertEquals(36, first.length)
    }
}
