package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.database.SoundBucketDatabase
import com.woodarddigital.soundbucket.core.network.ClientSettings
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * Something outside Room that holds one account's data (download files, the stream cache, queued work). Modules that
 * own such data contribute one through a Hilt multibinding so [LocalDataCleaner] can wipe it without depending on them.
 * [wipe] must be safe to call at any time, including while the player or a worker is running.
 */
fun interface LocalWiper {
    suspend fun wipe()
}

/** Whose data the device holds: the user id and the server it came from. */
data class AccountIdentity(val userId: String, val server: String)

interface AccountIdentityStore {
    suspend fun get(): AccountIdentity?
    suspend fun set(identity: AccountIdentity?)
}

class SettingsAccountIdentityStore(private val settings: ClientSettings) : AccountIdentityStore {
    override suspend fun get(): AccountIdentity? = settings.identity()?.let { AccountIdentity(it.first, it.second) }

    override suspend fun set(identity: AccountIdentity?) {
        if (identity == null) settings.clearIdentity() else settings.saveIdentity(identity.userId, identity.server)
    }
}

/**
 * Full wipe, for an explicit sign-out and for signing in as someone else (or on another server): every table (cache,
 * progress, bookmarks, the outbox, sync cursors, flags), the in-memory search cache, and whatever the [wipers] own
 * (downloads, stream cache, queued work). Device settings (theme, server, Wi-Fi only...) stay. A running sync finishes
 * first. A failing wiper never stops the others.
 */
@Singleton
class LocalDataCleaner @Inject internal constructor(
    private val db: SoundBucketDatabase,
    private val engine: SyncEngine,
    private val search: SearchRepository,
    private val wipers: Set<@JvmSuppressWildcards LocalWiper>,
    private val identity: AccountIdentityStore,
) {
    suspend fun clearAll() {
        engine.whilePaused {
            // Files and work first: their records are still there to say what to remove.
            wipers.forEach { w ->
                try {
                    withContext(Dispatchers.IO) { w.wipe() }
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    // Keep going: a stuck cache must not leave the database full of someone else's data.
                }
            }
            // clearAllTables blocks, so it must not run on the main thread.
            withContext(Dispatchers.IO) { db.clearAllTables() }
        }
        search.clearCache()
        identity.set(null)
    }
}
