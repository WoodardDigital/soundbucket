package com.woodarddigital.soundbucket.core.model

import kotlinx.serialization.Serializable

// Phase A5 wire types, written by hand from packages/api/src and apps/web/src/lib/api/client.ts.

@Serializable
data class PreferencesResponse(val preferences: UserPreferences)

@Serializable
data class ChangePasswordRequest(val currentPassword: String? = null, val newPassword: String, val passkey: PasskeyProofBody? = null) {
    override fun toString() = "ChangePasswordRequest(redacted)"
}

@Serializable
data class PasswordRequest(val password: String) {
    override fun toString() = "PasswordRequest(redacted)"
}

/** `POST /api/me/recovery-codes`: the password and, with two-factor on, a current authenticator code; or a [passkey] proof instead of both. */
@Serializable
data class RecoveryCodesRequest(val password: String? = null, val code: String? = null, val passkey: PasskeyProofBody? = null) {
    override fun toString() = "RecoveryCodesRequest(redacted)"
}

@Serializable
data class TotpDisableRequest(val password: String? = null, val code: String? = null, val passkey: PasskeyProofBody? = null) {
    override fun toString() = "TotpDisableRequest(redacted)"
}

/** One row of `GET /api/me/sessions`. [kind] is `web` or `device`. */
@Serializable
data class SessionInfo(
    val id: String,
    val kind: String = "web",
    val deviceName: String? = null,
    val userAgent: String? = null,
    val ip: String? = null,
    val createdAt: Long = 0,
    val lastSeenAt: Long = 0,
    val idleExpiresAt: Long = 0,
    val absoluteExpiresAt: Long = 0,
    val current: Boolean = false,
)

@Serializable
data class SessionsResponse(val sessions: List<SessionInfo> = emptyList())

@Serializable
data class StorageLibrary(
    val id: String,
    val name: String,
    val kind: String,
    val bytes: Long = 0,
    val itemCount: Int = 0,
    val storage: String = "s3",
)

@Serializable
data class StorageAllowance(val usedBytes: Long = 0, val maxBytes: Long = 0)

@Serializable
data class StorageTotals(val s3: Long = 0, val gdrive: Long = 0)

/** `GET /api/storage/summary`. [allowance] is null for admins and for accounts with no allowance. */
@Serializable
data class StorageSummary(
    val libraries: List<StorageLibrary> = emptyList(),
    val allowance: StorageAllowance? = null,
    val totalBytes: Long? = null,
    val totalsByStorage: StorageTotals? = null,
)
