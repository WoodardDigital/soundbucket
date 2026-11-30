package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.network.ClientSettings
import com.woodarddigital.soundbucket.core.network.SoundBucketApi
import com.woodarddigital.soundbucket.core.network.asBase
import javax.inject.Inject
import javax.inject.Singleton

/**
 * Keeps one account's data from leaking into the next. A 401 only clears the token, so downloads and cached data stay;
 * at the next successful sign-in [onSignedIn] compares who this is with who the data belongs to and wipes everything
 * when it is someone else or another server. The same user keeps everything, and the outbox flushes as usual.
 */
interface AccountGuard {
    /** Call right after the token is saved. Throws when `GET /api/me` fails (the caller then drops the token). */
    suspend fun onSignedIn()

    /** Records [userId] as the owner of the local data on the current server (when the app starts signed in). */
    suspend fun remember(userId: String)

    object None : AccountGuard {
        override suspend fun onSignedIn() = Unit
        override suspend fun remember(userId: String) = Unit
    }
}

@Singleton
class IdentityAccountGuard @Inject internal constructor(
    private val api: SoundBucketApi,
    private val settings: ClientSettings,
    private val identity: AccountIdentityStore,
    private val cleaner: LocalDataCleaner,
) : AccountGuard {
    override suspend fun onSignedIn() {
        val me = api.me()
        val now = AccountIdentity(me.id, settings.currentServer()?.asBase().orEmpty())
        if (identity.get() != now) cleaner.clearAll()
        identity.set(now)
    }

    override suspend fun remember(userId: String) {
        identity.set(AccountIdentity(userId, settings.currentServer()?.asBase().orEmpty()))
    }
}
