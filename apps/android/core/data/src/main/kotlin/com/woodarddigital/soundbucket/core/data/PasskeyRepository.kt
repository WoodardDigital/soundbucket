package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.model.ClientErrorReport
import com.woodarddigital.soundbucket.core.model.PasskeyLoginRequest
import com.woodarddigital.soundbucket.core.model.PasskeyOptionsResponse
import com.woodarddigital.soundbucket.core.model.PasskeyRegisterRequest
import com.woodarddigital.soundbucket.core.model.PasskeyRenameRequest
import com.woodarddigital.soundbucket.core.model.PasskeyView
import com.woodarddigital.soundbucket.core.model.PasskeysListResponse
import com.woodarddigital.soundbucket.core.model.VersionPasskeys
import com.woodarddigital.soundbucket.core.network.ApiException
import com.woodarddigital.soundbucket.core.network.ClientSettings
import com.woodarddigital.soundbucket.core.network.ErrorContext
import com.woodarddigital.soundbucket.core.network.PasskeyApi
import com.woodarddigital.soundbucket.core.network.managementMessage
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/**
 * Passkeys: sign-in, the signed-in user's list (add, rename, remove), step-up proofs and the admin removal routes
 * (docs/API.md "Passkeys"). Every ceremony fetches fresh options: the server's ceremonies are single use and live
 * 5 minutes, even when an attempt fails or is cancelled.
 */
@Singleton
class PasskeyRepository @Inject constructor(
    private val api: PasskeyApi,
    private val authenticator: PasskeyAuthenticator,
    private val auth: AuthRepository,
    private val settings: ClientSettings,
) : PasskeyStepUp {
    /** This phone can do passkeys (Android 14+). Whether the server can is [serverPasskeys] / `MePasskeys.available`. */
    override val supported: Boolean get() = authenticator.isSupported

    /** The host name of the last ceremony, for the `assetlinks.json` check after a refusal. */
    @Volatile private var lastRpId: String? = null

    /** `GET /api/version` → `passkeys` of the saved server; null on older servers or when it can't be reached. */
    suspend fun serverPasskeys(): VersionPasskeys? = try {
        auth.serverVersion()?.passkeys?.also { p -> p.rpId?.let { lastRpId = it } }
    } catch (e: CancellationException) {
        throw e
    } catch (_: Exception) {
        null
    }

    /**
     * Username-less sign-in: options, the phone's sheet, then `verify` as a device. Stores the token like a password
     * sign-in. Throws [PasskeyException] or [ApiException] (401 `invalid_challenge` / `invalid_credentials`).
     */
    suspend fun signIn(): LoginOutcome.SignedIn {
        val options = remember(api.loginOptions())
        val response = authenticator.get(options.publicKey.toString())
        val session = api.loginVerify(PasskeyLoginRequest(options.ceremony, parse(response), "device", auth.deviceLabel()))
        return auth.signedInWith(session)
    }

    suspend fun list(): PasskeysListResponse = api.list()

    /** Step 1 of adding one: needs a step-up (run it through a [StepUpGate]). */
    suspend fun registrationOptions(proof: StepUpProof?): PasskeyOptionsResponse = remember(api.registerOptions(proof.toFields()))

    /** Step 2: the phone makes the passkey, the server stores it under a suggested name. */
    suspend fun finishRegistration(options: PasskeyOptionsResponse): PasskeyView {
        val response = parse(authenticator.create(options.publicKey.toString()))
        return api.register(PasskeyRegisterRequest(options.ceremony, response, suggestedName(response))).passkey
    }

    suspend fun rename(id: String, name: String): PasskeyView = api.rename(id, PasskeyRenameRequest(name.trim())).passkey

    suspend fun remove(id: String) {
        api.remove(id)
    }

    suspend fun adminList(userId: String): List<PasskeyView> = api.adminList(userId).passkeys

    suspend fun adminRemove(userId: String, passkeyId: String) {
        api.adminRemove(userId, passkeyId)
    }

    suspend fun adminRemoveAll(userId: String): Int = api.adminRemoveAll(userId).removed

    override suspend fun proof(): StepUpProof.Passkey {
        val options = remember(api.stepUpOptions())
        val response = authenticator.get(options.publicKey.toString())
        return StepUpProof.Passkey(options.ceremony, parse(response))
    }

    override suspend fun failureText(e: Throwable): String? = message(e, ErrorContext.Generic)

    /**
     * The sentence for any passkey failure; null for a cancel. When the server refused what the phone produced (or the
     * provider refused the host), it checks the server's `assetlinks.json`: a server that does not list this app's
     * certificate gets the "add the fingerprint" sentence instead of a generic one.
     */
    suspend fun message(e: Throwable, ctx: ErrorContext): String? {
        if (e is PasskeyException) {
            return when (e.failure) {
                PasskeyFailure.Cancelled -> null
                PasskeyFailure.NotAssociated, PasskeyFailure.Failed -> {
                    report(e)
                    if (appListedByServer() == false) PASSKEY_NOT_LISTED_TEXT else e.failure.text()
                }
                else -> e.failure.text()
            }
        }
        val refused = e is ApiException && (
            (e.status == 401 && e.code == "invalid_credentials") ||
                e.code == "passkey_verification_failed" || e.code == "invalid_passkey"
            )
        if (refused && appListedByServer() == false) return PASSKEY_NOT_LISTED_TEXT
        return e.managementMessage(ctx)
    }

    /**
     * Whether `https://<rpId>/.well-known/assetlinks.json` lets this app use the server's passkeys (relation
     * `get_login_creds` for this package and one of its certificates). Null when unknown (no host yet, network error).
     */
    suspend fun appListedByServer(): Boolean? {
        val rpId = lastRpId ?: return null
        val id = authenticator.identity
        if (id.packageName.isEmpty()) return null
        return try {
            assetLinksAllow(api.assetLinks(assetLinksUrl(rpId)), id)
        } catch (e: CancellationException) {
            throw e
        } catch (e: ApiException) {
            // 404: the server has no SB_ANDROID_CERT_SHA256 at all.
            if (e.status == 404) false else null
        } catch (_: Exception) {
            null
        }
    }

    /**
     * Providers fetch it from `https://<rpId>/` (the host root). The saved server's own scheme and port are used when it
     * is that host, which only matters for `http://localhost` development servers.
     */
    private suspend fun assetLinksUrl(rpId: String): String {
        val server = settings.currentServer()
        return if (server != null && server.host.equals(rpId, ignoreCase = true)) {
            server.newBuilder().encodedPath("/.well-known/assetlinks.json").query(null).build().toString()
        } else {
            "https://$rpId/.well-known/assetlinks.json"
        }
    }

    private fun remember(options: PasskeyOptionsResponse): PasskeyOptionsResponse {
        rpIdOf(options.publicKey)?.let { lastRpId = it }
        return options
    }

    /** One report per unexplained provider failure, with the exception type only (never its message or any JSON). */
    private suspend fun report(e: PasskeyException) {
        runCatching {
            api.clientError(
                ClientErrorReport(
                    kind = "error",
                    message = "Passkey failed: ${e.failure}",
                    page = "/passkey",
                    appVersion = authenticator.identity.appVersion.take(64),
                    context = mapOf("type" to (e.type ?: "unknown").take(200)),
                ),
            )
        }
    }

    private fun parse(json: String): JsonObject = try {
        StoreJson.json.parseToJsonElement(json).jsonObject
    } catch (e: Exception) {
        throw PasskeyException(PasskeyFailure.Failed, "bad_response_json", e)
    }

    companion object {
        /** The relying-party id of either kind of options: `rpId` (sign-in) or `rp.id` (registration). */
        fun rpIdOf(publicKey: JsonObject): String? =
            publicKey["rpId"]?.jsonPrimitive?.contentOrNull
                ?: (publicKey["rp"] as? JsonObject)?.get("id")?.jsonPrimitive?.contentOrNull

        /**
         * The name a new passkey gets (the web's rule): "This device" for a platform passkey (screen lock, or a password
         * manager on this phone), "Security key" for a roaming key over USB, NFC or Bluetooth, otherwise "Passkey". It
         * can be renamed straight away.
         */
        fun suggestedName(response: JsonObject): String {
            val attachment = response["authenticatorAttachment"]?.jsonPrimitive?.contentOrNull
            val transports = ((response["response"] as? JsonObject)?.get("transports") as? JsonArray)
                ?.mapNotNull { it.jsonPrimitive.contentOrNull }.orEmpty()
            return when {
                attachment == "platform" -> "This device"
                attachment == "cross-platform" && transports.any { it == "usb" || it == "nfc" || it == "ble" } -> "Security key"
                else -> "Passkey"
            }
        }

        /** True when [links] (an `assetlinks.json` array) grants `get_login_creds` to [id]'s package and a certificate of it. */
        fun assetLinksAllow(links: kotlinx.serialization.json.JsonElement, id: AppIdentity): Boolean {
            val mine = id.signingFingerprints.map { it.uppercase() }.toSet()
            val statements = links as? JsonArray ?: return false
            return statements.any { st ->
                val o = st as? JsonObject ?: return@any false
                val relations = (o["relation"] as? JsonArray)?.mapNotNull { it.jsonPrimitive.contentOrNull }.orEmpty()
                val target = o["target"] as? JsonObject ?: return@any false
                val pkg = target["package_name"]?.jsonPrimitive?.contentOrNull
                val prints = (target["sha256_cert_fingerprints"] as? JsonArray)
                    ?.mapNotNull { it.jsonPrimitive.contentOrNull?.uppercase() }.orEmpty()
                "delegate_permission/common.get_login_creds" in relations && pkg == id.packageName && prints.any { it in mine }
            }
        }
    }
}
