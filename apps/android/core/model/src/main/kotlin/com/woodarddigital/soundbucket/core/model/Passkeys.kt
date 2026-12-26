package com.woodarddigital.soundbucket.core.model

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject

// Passkey (WebAuthn) wire types, written by hand from packages/api/src/passkeys.ts. The ceremony options (`publicKey`)
// and the authenticator's answers stay raw JSON: the app passes them between the server and Credential Manager unchanged.

/** Most passkeys one account may hold (`PASSKEY_MAX`). */
const val PASSKEY_MAX = 10

/** `GET /api/version` → `passkeys`. Absent on older servers: treat as unavailable. */
@Serializable
data class VersionPasskeys(val available: Boolean = false, val rpId: String? = null)

/**
 * `GET /api/me` → `passkeys`. [reason] (`off`, `no_public_url`, `public_url_not_https`, `public_url_is_ip`) is sent to
 * admins only. [count] is this user's passkeys that work at this address. Absent on older servers.
 */
@Serializable
data class MePasskeys(
    val available: Boolean = false,
    val rpId: String? = null,
    val origin: String? = null,
    val reason: String? = null,
    val count: Int = 0,
    val max: Int = PASSKEY_MAX,
)

/** One passkey as its owner or an admin sees it. [usable] is false for one made for another host name: remove only. */
@Serializable
data class PasskeyView(
    val id: String,
    val name: String,
    val createdAt: Long = 0,
    val lastUsedAt: Long? = null,
    val synced: Boolean = false,
    /** `single_device` or `multi_device`. */
    val deviceType: String = "single_device",
    val transports: List<String> = emptyList(),
    val usable: Boolean = true,
    val rpId: String = "",
)

/** Every options endpoint: send [publicKey] to Credential Manager as is, and [ceremony] back with its answer. Single use, 5 minutes. */
@Serializable
data class PasskeyOptionsResponse(val ceremony: String, val publicKey: JsonObject) {
    override fun toString() = "PasskeyOptionsResponse(redacted)"
}

/** `POST /api/auth/passkey/verify` (public). Answers like a password sign-in: a bearer token for `client: "device"`. */
@Serializable
data class PasskeyLoginRequest(
    val ceremony: String,
    val response: JsonObject,
    val client: String = "device",
    val deviceName: String? = null,
) {
    override fun toString() = "PasskeyLoginRequest(redacted)"
}

/** `POST /api/me/passkeys`. The server names it "Passkey" when [name] is null. */
@Serializable
data class PasskeyRegisterRequest(val ceremony: String, val response: JsonObject, val name: String? = null) {
    override fun toString() = "PasskeyRegisterRequest(redacted)"
}

@Serializable
data class PasskeyRenameRequest(val name: String)

@Serializable
data class PasskeyResponse(val passkey: PasskeyView)

@Serializable
data class PasskeysListResponse(val passkeys: List<PasskeyView> = emptyList(), val max: Int = PASSKEY_MAX)

@Serializable
data class AdminPasskeysResponse(val passkeys: List<PasskeyView> = emptyList())

@Serializable
data class AdminPasskeysRemoved(val removed: Int = 0)

/** A fresh passkey assertion standing in for the password (and two-factor code) of a step-up (`PasskeyProof`). */
@Serializable
data class PasskeyProofBody(val ceremony: String, val response: JsonObject) {
    override fun toString() = "PasskeyProofBody(redacted)"
}
