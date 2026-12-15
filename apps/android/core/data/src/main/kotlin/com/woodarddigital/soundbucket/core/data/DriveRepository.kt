package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.model.CreateDriveConnectionRequest
import com.woodarddigital.soundbucket.core.model.CreateLibraryRequest
import com.woodarddigital.soundbucket.core.model.DriveAuthorizeRequest
import com.woodarddigital.soundbucket.core.model.DriveConfirmRequest
import com.woodarddigital.soundbucket.core.model.DriveConnection
import com.woodarddigital.soundbucket.core.model.DriveDisconnectResponse
import com.woodarddigital.soundbucket.core.model.DriveFolderCheck
import com.woodarddigital.soundbucket.core.model.DriveFolderCheckRequest
import com.woodarddigital.soundbucket.core.model.DriveFolderPage
import com.woodarddigital.soundbucket.core.model.DriveLibraryStatus
import com.woodarddigital.soundbucket.core.model.DriveSource
import com.woodarddigital.soundbucket.core.model.DriveStatus
import com.woodarddigital.soundbucket.core.model.LibraryGrant
import com.woodarddigital.soundbucket.core.model.LibraryGrantsResponse
import com.woodarddigital.soundbucket.core.model.ScanBody
import com.woodarddigital.soundbucket.core.model.ShareBody
import com.woodarddigital.soundbucket.core.model.UserLibrary
import com.woodarddigital.soundbucket.core.network.ApiException
import com.woodarddigital.soundbucket.core.network.DriveApi
import com.woodarddigital.soundbucket.core.network.UploadsApi
import java.net.URI
import java.net.URLDecoder
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/**
 * What the OAuth return link says: `soundbucket://drive/connected?connection=<id>&result=<ok|denied|error>&reason=<code>`.
 * [result] is lower case; anything other than `ok` is a failure and [reason] is the server's code (`oauth_denied`, ...).
 */
data class DriveReturn(val connectionId: String?, val result: String, val reason: String?, val confirm: String? = null) {
    /** `pending` is the app flow's success: it is only connected once [DriveRepository.confirm] answers 200. */
    val pending: Boolean get() = result == "pending" && confirm != null && connectionId != null
    val ok: Boolean get() = result == "ok"

    /** The one-time code never reaches a log. */
    override fun toString(): String = "DriveReturn(connectionId=$connectionId, result=$result, reason=$reason, confirm=${if (confirm != null) "<redacted>" else "null"})"
}

/**
 * Reads the Drive return link, in the app's own form (`soundbucket://drive/connected?...`) or the web path the server
 * redirects to (`https://host/app/drive/connected?...`, `/library/drive/connect?...`; https only, the verified App Link). Both forms go through
 * [DriveReturns.onLink] and its same checks. Null for any other link.
 */
fun parseDriveReturn(link: String?): DriveReturn? {
    val s = link?.trim().orEmpty()
    if (s.isEmpty()) return null
    val uri = runCatching { URI(s) }.getOrNull() ?: return null
    val path = (uri.rawPath ?: "").trimEnd('/')
    val matches = when (uri.scheme?.lowercase()) {
        "soundbucket" -> uri.host == "drive" && path == "/connected"
        "https" -> path.endsWith("/app/drive/connected") || path.endsWith("/library/drive/connect")
        else -> false
    }
    if (!matches) return null
    val query = (uri.rawQuery ?: "").split('&').filter { it.isNotEmpty() }.associate {
        val kv = it.split('=', limit = 2)
        decode(kv[0]) to decode(kv.getOrElse(1) { "" })
    }
    val result = query["result"]?.lowercase()?.takeIf { it.isNotEmpty() } ?: return null
    return DriveReturn(query["connection"]?.takeIf { it.isNotEmpty() }, result, query["reason"]?.takeIf { it.isNotEmpty() }, query["confirm"]?.takeIf { it.isNotEmpty() })
}

private fun decode(s: String) = runCatching { URLDecoder.decode(s, "UTF-8") }.getOrDefault(s)

/**
 * Holds the return link from the browser until the Drive screen has shown it. Set by `MainActivity`.
 *
 * Any app or web page can fire `soundbucket://drive/connected`, so a return is only taken when this app sent the person
 * to Google for that connection a moment ago ([expect], kept in memory for [EXPECT_TTL_MS]). A return for another id, or
 * with nothing expected, is swallowed and ignored.
 */
@Singleton
class DriveReturns internal constructor(private val now: () -> Long) {
    @Inject constructor() : this({ System.nanoTime() / 1_000_000 })

    private val _pending = MutableStateFlow<DriveReturn?>(null)
    val pending: StateFlow<DriveReturn?> = _pending

    private class Expected(val connectionId: String, val at: Long)

    @Volatile
    private var expected: Expected? = null

    /** This app is opening Google for [connectionId]: its return is the only one accepted, for [EXPECT_TTL_MS]. */
    fun expect(connectionId: String) {
        expected = Expected(connectionId, now())
    }

    /**
     * True when [link] is a Drive return link (it is then this class's, even when it is ignored); false for any other
     * link. Only a return for the connection [expect]ed, within its time, is kept for the Drive screen.
     */
    fun onLink(link: String?): Boolean {
        val parsed = parseDriveReturn(link) ?: return false
        val e = expected
        if (e == null || now() - e.at > EXPECT_TTL_MS || parsed.connectionId != e.connectionId) return true
        expected = null
        _pending.value = parsed
        return true
    }

    fun consume() {
        _pending.value = null
    }

    companion object {
        const val EXPECT_TTL_MS = 15 * 60_000L
    }

    /** Takes the pending return atomically, so only one screen acts on it. */
    fun take(): DriveReturn? {
        while (true) {
            val cur = _pending.value ?: return null
            if (_pending.compareAndSet(cur, null)) return cur
        }
    }
}

/** What a service-account key file is allowed to be (the web's check): JSON, at most 64 KiB, type, and an `.iam.gserviceaccount.com` email. */
sealed interface KeyCheck {
    data class Valid(val email: String) : KeyCheck
    data class Invalid(val reason: String) : KeyCheck
}

fun checkServiceAccountKey(text: String): KeyCheck {
    if (text.length > MAX_KEY_CHARS) return KeyCheck.Invalid("That file is too big to be a key (64 KiB at most).")
    val obj = try {
        Json.parseToJsonElement(text).jsonObject
    } catch (_: Exception) {
        return KeyCheck.Invalid("That file isn't JSON.")
    }
    if (obj["type"]?.jsonPrimitive?.contentOrNull != "service_account") {
        return KeyCheck.Invalid("That isn't a service account key (its type should be service_account).")
    }
    val email = obj["client_email"]?.jsonPrimitive?.contentOrNull.orEmpty()
    if (!email.endsWith(".iam.gserviceaccount.com")) {
        return KeyCheck.Invalid("That key has no service account email.")
    }
    return KeyCheck.Valid(email)
}

const val MAX_KEY_CHARS = 65_536

/** Confirm answered 200 with `result: "error"`: Google or the server refused; [reason] is the server's code. */
class DriveConfirmFailed(val reason: String?) : Exception("drive confirm failed: $reason")

const val CONFIRM_EXPIRED = "The connection request expired, please try again"

private val FOLDER_ID = Regex("^[A-Za-z0-9_-]{10,200}$")

/** Pulls the folder id out of what a person pastes: a `/folders/<id>` link, `?id=<id>`, or the bare id. Null when it is none of those. */
fun parseDriveFolder(input: String): String? {
    val s = input.trim()
    if (s.isEmpty()) return null
    Regex("/folders/([A-Za-z0-9_-]{10,200})").find(s)?.let { return it.groupValues[1] }
    Regex("[?&]id=([A-Za-z0-9_-]{10,200})").find(s)?.let { return it.groupValues[1] }
    return s.takeIf { FOLDER_ID.matches(it) }
}

/** The result of asking to connect with the browser. */
sealed interface AuthorizeResult {
    /** Open [url] in a Custom Tab; the server returns to the app when Google is done. */
    data class Open(val url: String) : AuthorizeResult

    /** The server did not accept the app return (an older server): connect this account from the web app. */
    data object NeedsWeb : AuthorizeResult
}

/** Google Drive: status, connections, the connect steps, folder checks, library creation and owner sharing. */
@Singleton
class DriveRepository @Inject constructor(
    private val api: DriveApi,
    private val uploads: UploadsApi,
    private val returns: DriveReturns,
) {
    suspend fun status(): DriveStatus = api.status()

    /** Null when the Drive routes are not mounted (404). */
    suspend fun statusOrNull(): DriveStatus? = try {
        api.status()
    } catch (e: CancellationException) {
        throw e
    } catch (e: ApiException) {
        if (e.status == 404) null else throw e
    }

    suspend fun connections(): List<DriveConnection> = api.connections().connections

    suspend fun connection(id: String): DriveConnection = api.connection(id).connection

    /** Mode B: the JSON key is validated here first (and again by the server, which tests it against Google). */
    suspend fun connectServiceAccount(keyJson: String, label: String? = null): DriveConnection =
        api.createConnection(CreateDriveConnectionRequest(mode = "service_account", label = label, serviceAccountKey = keyJson)).connection

    /** Modes A and C start with a connection row, then [authorize]. */
    suspend fun createConnection(mode: String, scopeLevel: String? = null, clientId: String? = null, clientSecret: String? = null): DriveConnection =
        api.createConnection(CreateDriveConnectionRequest(mode, scopeLevel = scopeLevel, clientId = clientId, clientSecret = clientSecret)).connection

    /**
     * Asks for the Google sign-in URL with `client: "app"`. A server that does not know the field (older build) answers
     * 400 `invalid_request`: that is [AuthorizeResult.NeedsWeb], not an error.
     */
    suspend fun authorize(connectionId: String, replaceAccount: Boolean = false): AuthorizeResult = try {
        val url = api.authorize(connectionId, DriveAuthorizeRequest(replaceAccount, client = "app")).authUrl
        // Only the return for this connection, started here, is accepted (see DriveReturns).
        returns.expect(connectionId)
        AuthorizeResult.Open(url)
    } catch (e: CancellationException) {
        throw e
    } catch (e: ApiException) {
        if (e.status == 400 && e.code == "invalid_request") AuthorizeResult.NeedsWeb else throw e
    }

    /**
     * Finishes an app-flow connect: the return link carried a one-time [code]. Only a 200 means connected. A 400
     * `oauth_confirm_invalid` means the request expired or was used: the caller shows [CONFIRM_EXPIRED]. The code is never stored.
     */
    suspend fun confirm(connectionId: String, code: String): DriveConnection {
        val res = api.confirm(connectionId, DriveConfirmRequest(code))
        if (res.result != "ok") throw DriveConfirmFailed(res.reason)
        return res.connection ?: api.connection(connectionId).connection
    }

    suspend fun test(id: String): DriveConnection = api.test(id).connection

    suspend fun disconnect(id: String): DriveDisconnectResponse = api.disconnect(id)

    /** One page of the folder browser under [parent] (`root`, `shared` or a folder id). */
    suspend fun folders(connectionId: String, parent: String, pageToken: String? = null): DriveFolderPage =
        api.folders(connectionId, parent, pageToken?.takeIf { it.isNotEmpty() })

    suspend fun checkFolder(connectionId: String, folder: String): DriveFolderCheck =
        api.checkFolder(DriveFolderCheckRequest(connectionId, folder))

    /** Creates the library, then asks for a first scan (best effort: a refused scan never fails the create). */
    suspend fun createLibrary(name: String, kind: String, connectionId: String, folder: String?, sermons: Boolean = false): UserLibrary {
        val request = CreateLibraryRequest(
            name.trim(), kind, DriveSource(connectionId = connectionId, folder = folder),
            if (kind == "book" && sermons) "sermons" else null,
        )
        val lib = uploads.createLibrary(request).library
        try {
            api.scan(lib.id, ScanBody())
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
        }
        return lib
    }

    suspend fun library(libraryId: String): DriveLibraryStatus = api.library(libraryId)

    suspend fun grants(libraryId: String): LibraryGrantsResponse = api.grants(libraryId)

    suspend fun share(libraryId: String, username: String, canDownload: Boolean): LibraryGrant =
        api.share(libraryId, username.trim(), ShareBody(canDownload)).grant

    suspend fun unshare(libraryId: String, userId: String) {
        api.unshare(libraryId, userId)
    }

    /** Returns true when a scan started, false when one was already running. */
    suspend fun rescan(libraryId: String, full: Boolean): Boolean = !api.scan(libraryId, ScanBody(if (full) true else null)).alreadyRunning

    suspend fun deleteLibrary(libraryId: String) = api.deleteLibrary(libraryId)
}
