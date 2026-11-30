package com.woodarddigital.soundbucket.core.database.entity

import androidx.room.Entity
import androidx.room.Index
import androidx.room.PrimaryKey

/** A cached home response part, e.g. key `home:continue` or `music:recent`. `json` is the ordered payload as received. */
@Entity(tableName = "home_rows")
data class HomeRowEntity(
    @PrimaryKey val key: String,
    val json: String,
    val fetchedAt: Long,
)

/** When a cacheable thing was last fetched (`books:list:<library>:<sort>`, `album:<id>`...), plus an optional server total. */
@Entity(tableName = "cache_meta")
data class CacheMetaEntity(
    @PrimaryKey val key: String,
    val fetchedAt: Long,
    val total: Int? = null,
)

/** Small key/value store for sync cursors such as `progressSince`, `bookmarksSince`, `likesUpdatedAt`. */
@Entity(tableName = "sync_state")
data class SyncStateEntity(
    @PrimaryKey val key: String,
    val value: String,
)

/**
 * A pending write. Rows are flushed in id order. A non-null `dedupeKey` means only the latest row for that key matters
 * (see `OutboxDao.enqueue`). `nextAttemptAt` is the earliest epoch ms a failed row may be retried.
 */
@Entity(
    tableName = "outbox",
    indices = [Index("kind", "nextAttemptAt"), Index("dedupeKey")],
)
data class OutboxEntity(
    @PrimaryKey(autoGenerate = true) val id: Long = 0,
    val kind: String,
    val payload: String,
    val createdAt: Long,
    val attempts: Int = 0,
    val lastError: String? = null,
    val nextAttemptAt: Long = 0,
    val dedupeKey: String? = null,
)
