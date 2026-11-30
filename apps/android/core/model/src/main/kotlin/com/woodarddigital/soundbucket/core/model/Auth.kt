package com.woodarddigital.soundbucket.core.model

import kotlinx.serialization.Serializable

// Wire types written by hand from packages/api/src/index.ts. Field names are the server's camelCase.

@Serializable
data class SessionUser(
    val id: String,
    val username: String,
    val displayName: String? = null,
    val isAdmin: Boolean = false,
    val totpEnabled: Boolean = false,
)

/** Returned by setup, login (without MFA), login with MFA and invite acceptance. */
@Serializable
data class SessionResponse(
    val user: SessionUser,
    val mfaSetupRequired: Boolean = false,
    val expiresAt: Long = 0,
    val token: String? = null,
)

/**
 * `POST /api/auth/login` answers with either a session or `{mfaRequired: true, challenge}`; one class holds both.
 */
@Serializable
data class LoginResponse(
    val mfaRequired: Boolean = false,
    val challenge: String? = null,
    val user: SessionUser? = null,
    val mfaSetupRequired: Boolean = false,
    val expiresAt: Long = 0,
    val token: String? = null,
) {
    fun toSession(): SessionResponse? =
        user?.let { SessionResponse(it, mfaSetupRequired, expiresAt, token) }
}

@Serializable
data class LoginRequest(
    val username: String,
    val password: String,
    val client: String = "device",
    val deviceName: String? = null,
)

/** Send exactly one of [code] or [recoveryCode]. */
@Serializable
data class MfaLoginRequest(
    val challenge: String,
    val code: String? = null,
    val recoveryCode: String? = null,
)

@Serializable
data class SetupRequest(
    val token: String,
    val username: String,
    val password: String,
    val displayName: String? = null,
    val client: String = "device",
    val deviceName: String? = null,
)

/** `POST /api/password-resets/:token`. */
@Serializable
data class ResetPasswordRequest(val newPassword: String)

@Serializable
data class AcceptInviteRequest(
    val username: String,
    val password: String,
    val displayName: String? = null,
    val client: String = "device",
    val deviceName: String? = null,
)

@Serializable
data class InviteStatus(val valid: Boolean = false, val expiresAt: Long? = null)

@Serializable
data class SetupStatus(val setupRequired: Boolean = false)

@Serializable
data class ServerVersion(val version: String, val node: String? = null)

@Serializable
data class OkResponse(val ok: Boolean = true)

@Serializable
data class TotpBeginRequest(val password: String)

@Serializable
data class TotpBeginResponse(val secret: String, val otpauthUri: String)

@Serializable
data class TotpConfirmRequest(val code: String)

@Serializable
data class RecoveryCodesResponse(val recoveryCodes: List<String>)
