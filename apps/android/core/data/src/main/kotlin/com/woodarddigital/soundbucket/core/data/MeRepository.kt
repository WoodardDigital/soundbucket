package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.database.dao.LibraryDao
import com.woodarddigital.soundbucket.core.database.dao.SyncStateDao
import com.woodarddigital.soundbucket.core.model.LegacyThemes
import com.woodarddigital.soundbucket.core.model.MeLibrary
import com.woodarddigital.soundbucket.core.model.MePasskeys
import com.woodarddigital.soundbucket.core.model.MeResponse
import com.woodarddigital.soundbucket.core.model.QuotaView
import com.woodarddigital.soundbucket.core.model.RequestsConfig
import com.woodarddigital.soundbucket.core.model.UploadsAvailability
import com.woodarddigital.soundbucket.core.model.UserPreferences
import com.woodarddigital.soundbucket.core.network.ApiException
import com.woodarddigital.soundbucket.core.network.RequestsApi
import com.woodarddigital.soundbucket.core.network.SoundBucketApi
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.jsonPrimitive

/** Library kinds as the server names them. */
object LibraryKind {
    const val BOOK = "book"
    const val MUSIC = "music"
    const val PODCAST = "podcast"
    const val SERMON = "sermon"
}

/** The signed-in account as last seen on the server. */
data class MeUser(
    val id: String,
    val username: String,
    val displayName: String?,
    val isAdmin: Boolean,
    val totpEnabled: Boolean,
    val mfaSetupRequired: Boolean,
)

/**
 * Everything the shell needs to decide what to show, readable offline. Before the first successful `GET /api/me`
 * [user] is null and every list is empty.
 */
data class MeSnapshot(
    val user: MeUser? = null,
    val libraries: List<MeLibrary> = emptyList(),
    /** Libraries the account can reach but hid for itself. They are not in [libraries]; management screens still need them. */
    val hiddenLibraries: List<MeLibrary> = emptyList(),
    val preferences: UserPreferences = UserPreferences(),
    val quota: QuotaView? = null,
    val uploads: UploadsAvailability? = null,
    /** `drive.enabled && drive.canConnect` from `GET /api/me`. */
    val driveAvailable: Boolean = false,
    /** `GET /api/requests/config` said `enabled && canRequest` (404, other errors and "no music library" mean false). */
    val requestsAvailable: Boolean = false,
    /** The last podcast call answered 503 `podcasts_disabled`. */
    val podcastsDisabled: Boolean = false,
    /** `playMinSeconds` from `GET /api/me`, or null when the server does not say (S3). */
    val playMinSeconds: Int? = null,
    /** `passkeys` from `GET /api/me`; null on servers older than passkeys. */
    val passkeys: MePasskeys? = null,
) {
    val loaded: Boolean get() = user != null

    /** Every library the account can reach: the ones it listens to and the ones it hid. For management, not browsing. */
    val reachableLibraries: List<MeLibrary> get() = libraries + hiddenLibraries

    fun libraries(kind: String): List<MeLibrary> = libraries.filter { it.kind == kind }

    /** Book libraries for the Books tab: sermons libraries have their own Sermons tab. */
    val bookLibraries: List<MeLibrary> get() = libraries(LibraryKind.BOOK).filterNot { it.isSermons }

    /** Sermons libraries the account can see (owned or granted). */
    val sermonLibraries: List<MeLibrary> get() = libraries.filter { it.isSermons }
    val musicLibraries: List<MeLibrary> get() = libraries(LibraryKind.MUSIC)
    val podcastLibraries: List<MeLibrary> get() = libraries(LibraryKind.PODCAST)

    /** A podcast library exists and the server has podcasts switched on. */
    val podcastsAvailable: Boolean get() = podcastLibraries.isNotEmpty() && !podcastsDisabled

    /** The server accepts uploads and at least one library can take them (or the user may create one). */
    val uploadsAvailable: Boolean
        get() = uploads?.available == true && (uploads.canCreateLibraries || libraries.any { it.canUpload == true })

    /**
     * The library a list should open on: the account preference for [kind] when it names a library that still exists
     * and is of that kind (inventory 6.2: gone or wrong-kind ids read as null), else null, meaning "all libraries".
     */
    fun defaultLibrary(kind: String): MeLibrary? {
        val id = when (kind) {
            LibraryKind.BOOK -> preferences.booksLibrary
            LibraryKind.MUSIC -> preferences.musicLibrary
            else -> null
        } ?: return null
        return libraries.firstOrNull { it.id == id && it.kind == kind && !it.isSermons }
    }
}

interface MeRepository {
    /** Emits again whenever the cached account, libraries or feature flags change. Works offline. */
    val snapshot: Flow<MeSnapshot>

    suspend fun current(): MeSnapshot

    /** `GET /api/me` (and `/api/requests/config` when a music library exists), at most every [Ttl.ME_MS] unless [force]. */
    suspend fun refresh(force: Boolean = false): RefreshResult

    /** Called by the podcasts repository when `/api/podcasts*` answers 503 `podcasts_disabled` (true) or succeeds. */
    suspend fun setPodcastsDisabled(disabled: Boolean)
}

internal object MeKeys {
    const val ME = "me"
    const val REQUESTS = "requestsConfig"
    const val PODCASTS_DISABLED = "podcastsDisabled"
}

@Singleton
class RoomMeRepository @Inject internal constructor(
    private val api: SoundBucketApi,
    private val requestsApi: RequestsApi,
    private val libraries: LibraryDao,
    private val syncState: SyncStateDao,
    private val gate: CacheGate,
) : MeRepository {

    override val snapshot: Flow<MeSnapshot> = combine(
        libraries.observeAll(),
        syncState.observe(MeKeys.ME),
        syncState.observe(MeKeys.REQUESTS),
        syncState.observe(MeKeys.PODCASTS_DISABLED),
    ) { libs, meJson, requestsJson, podcastsOff ->
        build(libs.map { it.toModel() }, meJson, requestsJson, podcastsOff)
    }

    override suspend fun current(): MeSnapshot = snapshot.first()

    override suspend fun refresh(force: Boolean): RefreshResult = gate.refresh("me", Ttl.ME_MS, force) {
        val me = api.me()
        libraries.replaceAll(me.libraries.mapIndexed { i, l -> l.toEntity(i) })
        syncState.set(MeKeys.ME, StoreJson.json.encodeToString(MeResponse.serializer(), me.copy(libraries = emptyList())))
        refreshRequests(me)
        null
    }

    override suspend fun setPodcastsDisabled(disabled: Boolean) {
        if (disabled) syncState.set(MeKeys.PODCASTS_DISABLED, "1") else syncState.delete(MeKeys.PODCASTS_DISABLED)
    }

    /**
     * Requests (Lidarr) only matter with a music library. A 404 (route not mounted) or any other server error means
     * "off"; a network failure keeps whatever was known, so going offline does not hide the request row.
     */
    private suspend fun refreshRequests(me: MeResponse) {
        if (me.libraries.none { it.kind == LibraryKind.MUSIC }) {
            syncState.delete(MeKeys.REQUESTS)
            return
        }
        try {
            val config = requestsApi.config()
            syncState.set(MeKeys.REQUESTS, StoreJson.json.encodeToString(RequestsConfig.serializer(), config))
        } catch (e: ApiException) {
            if (!e.isNetwork) syncState.delete(MeKeys.REQUESTS)
        }
    }

    private fun build(libs: List<MeLibrary>, meJson: String?, requestsJson: String?, podcastsOff: String?): MeSnapshot {
        // A copy cached before the theme rename still has the old ids; map them forward.
        val me = meJson?.let {
            runCatching {
                StoreJson.json.decodeFromJsonElement(
                    MeResponse.serializer(),
                    LegacyThemes.me(StoreJson.json.parseToJsonElement(it)),
                )
            }.getOrNull()
        }
        val requests = requestsJson?.let {
            runCatching { StoreJson.json.decodeFromString(RequestsConfig.serializer(), it) }.getOrNull()
        }
        if (me == null) return MeSnapshot(libraries = libs, podcastsDisabled = podcastsOff == "1")
        return MeSnapshot(
            user = MeUser(me.id, me.username, me.displayName, me.isAdmin, me.totpEnabled, me.mfaSetupRequired),
            libraries = libs,
            hiddenLibraries = me.hiddenLibraries,
            preferences = me.preferences ?: UserPreferences(),
            quota = me.quota,
            uploads = me.uploads,
            driveAvailable = driveAvailable(me),
            requestsAvailable = requests?.let { it.enabled && it.canRequest } ?: false,
            podcastsDisabled = podcastsOff == "1",
            playMinSeconds = me.playMinSeconds,
            passkeys = me.passkeys,
        )
    }

    private fun driveAvailable(me: MeResponse): Boolean {
        val drive = me.drive as? JsonObject ?: return false
        val enabled = drive["enabled"]?.jsonPrimitive?.booleanOrNull ?: false
        val canConnect = drive["canConnect"]?.jsonPrimitive?.booleanOrNull ?: false
        return enabled && canConnect
    }
}
