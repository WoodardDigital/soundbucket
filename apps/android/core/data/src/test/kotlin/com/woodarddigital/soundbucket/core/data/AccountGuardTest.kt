package com.woodarddigital.soundbucket.core.data

import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import com.woodarddigital.soundbucket.core.database.entity.BookEntity
import com.woodarddigital.soundbucket.core.network.ClientSettings
import com.woodarddigital.soundbucket.core.network.normalizeServerUrl
import java.io.File
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class MemoryIdentity(var value: AccountIdentity? = null) : AccountIdentityStore {
    override suspend fun get() = value
    override suspend fun set(identity: AccountIdentity?) { value = identity }
}

class CountingWiper(private val fail: Boolean = false) : LocalWiper {
    var runs = 0
    override suspend fun wipe() {
        runs++
        if (fail) error("stuck")
    }
}

class AccountGuardTest : SyncTestBase() {
    @get:Rule val tmp = TemporaryFolder()

    private val serverA = "https://a.example"
    private val serverB = "https://b.example"
    private val identity = MemoryIdentity()
    private val wiper = CountingWiper()
    private var n = 0
    private lateinit var settings: ClientSettings

    private fun guard(server: String = serverA): IdentityAccountGuard {
        settings = ClientSettings(PreferenceDataStoreFactory.create { File(tmp.root, "s${n++}.preferences_pb") })
        runBlocking { settings.setServer(normalizeServerUrl(server)!!) }
        val me = RoomMeRepository(authApi, requestsApi, db.libraryDao(), db.syncStateDao(), cache())
        val search = NetworkSearchRepository(itemsApi, podcastsApi, musicApi, me, sermonsApi)
        val cleaner = LocalDataCleaner(db, engine(), search, setOf(wiper, CountingWiper(fail = true)), identity)
        return IdentityAccountGuard(authApi, settings, identity, cleaner)
    }

    private fun meAs(id: String) {
        routes["/api/me"] = { json("""{"id":"$id","username":"$id","libraries":[]}""") }
    }

    private suspend fun seed() {
        db.bookDao().upsertBook(BookEntity("b1", "lb", "T", null, "[]", "[]", "[]", "", 1, null, 1))
        writer().enqueueProgress("b1", positionMs = 5, durationMs = 10, isFinished = false)
    }

    @Test
    fun aFirstSignInRecordsWhoOwnsTheData() = runBlocking {
        meAs("u1")
        guard().onSignedIn()
        assertEquals(AccountIdentity("u1", serverA), identity.value)
    }

    @Test
    fun theSameUserSigningBackInKeepsEverythingIncludingTheOutbox() = runBlocking {
        meAs("u1")
        val g = guard()
        g.onSignedIn()
        wiper.runs = 0
        seed()
        // a 401 only clears the token; nothing touches the data. Signing in again as the same user on the same server:
        g.onSignedIn()
        assertEquals(0, wiper.runs)
        assertNotNull(db.bookDao().getById("b1"))
        assertEquals(1, db.outboxDao().count())
        // and the queued write still flushes for that user
        routes["/api/sync"] = ::applyAll
        routes["/api/progress"] = { json("""{"progress":[]}""") }
        routes["/api/likes/ids"] = { json("""{"ids":[]}""") }
        engine().flush()
        assertEquals(1, requestsTo("/api/sync").size)
        assertEquals(0, db.outboxDao().count())
    }

    @Test
    fun aDifferentUserWipesEverythingBeforeContinuing() = runBlocking {
        meAs("u1")
        val g = guard()
        g.onSignedIn()
        wiper.runs = 0
        seed()
        meAs("u2")
        g.onSignedIn()
        assertEquals(1, wiper.runs)
        assertNull(db.bookDao().getById("b1"))
        assertEquals(0, db.outboxDao().count())
        assertEquals(AccountIdentity("u2", serverA), identity.value)
    }

    @Test
    fun aDifferentServerWipesEvenForTheSameUserId() = runBlocking {
        meAs("u1")
        guard(serverA).onSignedIn()
        wiper.runs = 0
        seed()
        guard(serverB).onSignedIn()
        assertEquals(1, wiper.runs)
        assertNull(db.bookDao().getById("b1"))
        assertEquals(AccountIdentity("u1", serverB), identity.value)
    }

    @Test
    fun aMissingStoredIdentityIsTreatedAsSomeoneElse() = runBlocking {
        meAs("u1")
        val g = guard()
        seed()
        g.onSignedIn()
        assertEquals(1, wiper.runs)
        assertNull(db.bookDao().getById("b1"))
    }

    @Test
    fun explicitSignOutWipesAndForgetsTheIdentity() = runBlocking {
        meAs("u1")
        val g = guard()
        g.onSignedIn()
        wiper.runs = 0
        seed()
        val me = RoomMeRepository(authApi, requestsApi, db.libraryDao(), db.syncStateDao(), cache())
        LocalDataCleaner(db, engine(), NetworkSearchRepository(itemsApi, podcastsApi, musicApi, me, sermonsApi), setOf(wiper), identity).clearAll()
        assertEquals(1, wiper.runs)
        assertNull(identity.value)
        assertNull(db.bookDao().getById("b1"))
        assertEquals(0, db.outboxDao().count())
        // device settings survive: the server is still set
        assertEquals(serverA, settings.currentServer()!!.toString().trimEnd('/'))
    }

    @Test
    fun aFailingMeCallThrowsAndKeepsTheDataAndIdentity() = runBlocking {
        meAs("u1")
        val g = guard()
        g.onSignedIn()
        wiper.runs = 0
        seed()
        routes["/api/me"] = { MockResponse().setResponseCode(500) }
        try {
            g.onSignedIn()
            fail("expected a failure")
        } catch (_: Exception) {
        }
        assertEquals(0, wiper.runs)
        assertNotNull(db.bookDao().getById("b1"))
        assertTrue(identity.value != null)
    }
}
