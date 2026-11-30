package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.database.dao.OutboxDao
import com.woodarddigital.soundbucket.core.database.dao.SyncStateDao
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.serializer

/**
 * Episodes taken off Home on this phone that the cached home may still list: kept until a home fetched after the hide
 * reached the server, so Home is right at once and offline. Stored in `sync_state` as a JSON list.
 */
internal object HomeHidden {
    const val KEY = "home:hiddenEpisodes"

    private val serializer = ListSerializer(String.serializer())

    fun decode(json: String?): Set<String> =
        json?.let { runCatching { StoreJson.json.decodeFromString(serializer, it) }.getOrNull() }?.toSet() ?: emptySet()

    fun encode(ids: Set<String>): String = StoreJson.json.encodeToString(serializer, ids.sorted())

    suspend fun get(syncState: SyncStateDao): Set<String> = decode(syncState.get(KEY))

    suspend fun set(syncState: SyncStateDao, ids: Set<String>) = syncState.set(KEY, encode(ids))

    /** The ids of every hide still waiting in the outbox (it may not have reached the server yet). */
    suspend fun pendingHides(outbox: OutboxDao): Set<String> = outbox.allOfKind(OutboxKind.OP)
        .mapNotNull { decodeOp(it.payload) as? WriteOp.HomeHide }
        .filter { it.hidden }
        .flatMapTo(mutableSetOf()) { it.episodeIds }
}
