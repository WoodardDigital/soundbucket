package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.model.ChangePasswordRequest
import com.woodarddigital.soundbucket.core.model.RecoveryCodesRequest
import com.woodarddigital.soundbucket.core.model.SessionInfo
import com.woodarddigital.soundbucket.core.model.StorageSummary
import com.woodarddigital.soundbucket.core.model.TotpDisableRequest
import com.woodarddigital.soundbucket.core.model.UserPreferences
import com.woodarddigital.soundbucket.core.network.AccountApi
import com.woodarddigital.soundbucket.core.network.ClientSettings
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * Builds the body of `PATCH /api/me/preferences` from the keys that changed. A null value is sent as JSON `null`
 * (clears a library choice); the server rejects unknown keys, so only pass the keys of `UserPreferences`.
 */
fun preferencesPatch(vararg changes: Pair<String, Any?>): JsonObject = JsonObject(
    changes.associate { (key, value) ->
        key to when (value) {
            null -> JsonNull
            is Boolean -> JsonPrimitive(value)
            is String -> JsonPrimitive(value)
            is JsonElement -> value
            else -> error("unsupported preference value for $key")
        }
    },
)

/** Account and security: preferences, password, two-factor, sessions and the storage summary (docs/API.md "Me"). */
@Singleton
class AccountRepository @Inject constructor(
    private val api: AccountApi,
    private val me: MeRepository,
    private val settings: ClientSettings,
) {
    /**
     * Saves [patch] and refreshes the cached account, so every screen sees the new defaults. A theme change is also
     * kept on the device, so the next launch (and the sign-in screens) start in it.
     */
    suspend fun updatePreferences(patch: JsonObject): UserPreferences {
        val saved = api.updatePreferences(patch).preferences
        if ("theme" in patch || "classicScheme" in patch) {
            settings.saveThemeChoice(saved.theme ?: "modern", saved.classicScheme ?: "system")
        }
        me.refresh(force = true)
        return saved
    }

    // Each of these takes the password (and code), or a fresh passkey proof in place of both (docs/API.md "Passkeys").

    suspend fun changePassword(current: String?, new: String, passkey: StepUpProof.Passkey? = null) {
        api.changePassword(ChangePasswordRequest(current.takeIf { passkey == null }, new, passkey?.body()))
    }

    /** Ten new recovery codes (the old ones stop working). Shown once. */
    suspend fun regenerateRecoveryCodes(password: String?, code: String?, passkey: StepUpProof.Passkey? = null): List<String> =
        if (passkey != null) {
            api.recoveryCodes(RecoveryCodesRequest(passkey = passkey.body())).recoveryCodes
        } else {
            api.recoveryCodes(RecoveryCodesRequest(password, code?.trim()?.ifEmpty { null })).recoveryCodes
        }

    suspend fun disableTotp(password: String?, code: String?, passkey: StepUpProof.Passkey? = null) {
        if (passkey != null) {
            api.totpDisable(TotpDisableRequest(passkey = passkey.body()))
        } else {
            api.totpDisable(TotpDisableRequest(password, code?.trim()))
        }
        me.refresh(force = true)
    }

    /** Call after enabling two-factor, so the account card shows it. */
    suspend fun refreshAccount() {
        me.refresh(force = true)
    }

    suspend fun sessions(): List<SessionInfo> = api.sessions().sessions

    suspend fun revokeSession(id: String) {
        api.revokeSession(id)
    }

    suspend fun storage(): StorageSummary = api.storageSummary()
}
