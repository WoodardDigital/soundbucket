package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.model.AcceptInviteRequest
import com.woodarddigital.soundbucket.core.model.ResetPasswordRequest
import com.woodarddigital.soundbucket.core.model.ServerVersion
import com.woodarddigital.soundbucket.core.model.LegacyThemes
import com.woodarddigital.soundbucket.core.model.LoginRequest
import com.woodarddigital.soundbucket.core.model.MeResponse
import com.woodarddigital.soundbucket.core.model.MfaLoginRequest
import com.woodarddigital.soundbucket.core.model.SessionResponse
import com.woodarddigital.soundbucket.core.model.SetupRequest
import com.woodarddigital.soundbucket.core.model.TotpBeginRequest
import com.woodarddigital.soundbucket.core.model.TotpBeginResponse
import com.woodarddigital.soundbucket.core.model.TotpConfirmRequest
import com.woodarddigital.soundbucket.core.network.ApiException
import com.woodarddigital.soundbucket.core.network.ClientSettings
import com.woodarddigital.soundbucket.core.network.SoundBucketApi
import com.woodarddigital.soundbucket.core.network.TokenStore
import com.woodarddigital.soundbucket.core.network.asBase
import com.woodarddigital.soundbucket.core.network.normalizeServerUrl
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.flow.Flow
import kotlinx.serialization.SerializationException

/** The label the server shows in the sessions list: `"<Build.MODEL> (Android)"`. Supplied by the app. */
fun interface DeviceNameProvider {
    fun deviceName(): String
}

sealed interface LoginOutcome {
    /** A session exists and the token is saved. [mfaSetupRequired] means the session is restricted. */
    data class SignedIn(val mfaSetupRequired: Boolean) : LoginOutcome

    data class MfaRequired(val challenge: String) : LoginOutcome
}

data class ServerCheck(val baseUrl: String, val version: String, val setupRequired: Boolean)

/** Everything the auth screens need from the server. Failures throw [ApiException]. */
@Singleton
class AuthRepository @Inject constructor(
    private val api: SoundBucketApi,
    private val tokens: TokenStore,
    private val settings: ClientSettings,
    private val guard: AccountGuard,
    private val deviceName: DeviceNameProvider,
) {
    val signedIn: Flow<Boolean> get() = tokens.hasToken
    val serverUrl get() = settings.serverUrl

    /** The last theme choice kept on this device: `(theme, scheme)` as the API names them, null when never saved. */
    val themeChoice: Flow<Pair<String?, String?>> get() = settings.themeChoice

    /** Keeps the account's theme so signed-out screens and the next launch start in it. */
    suspend fun rememberTheme(me: MeResponse) {
        settings.saveThemeChoice(LegacyThemes.themeId(me.preferences?.theme) ?: "modern", me.preferences?.classicScheme ?: "system")
    }

    private fun device(): String = deviceName.deviceName().trim().take(100).ifEmpty { "Android" }

    /** The name the server shows for this device's session (passkey sign-in sends it too). */
    fun deviceLabel(): String = device()

    /** Checks `GET /api/version` on [input] and, when it is a SoundBucket server, saves it as the server. */
    suspend fun checkServer(input: String): ServerCheck {
        val url = normalizeServerUrl(input)
            ?: throw ApiException(0, "invalid_server_url", "not a valid web address")
        val base = url.asBase()
        val version = try {
            api.version("$base/api/version")
        } catch (e: SerializationException) {
            throw ApiException(0, "not_soundbucket_server", "unexpected /api/version body", cause = e)
        }
        // Counts against the server's public rate limit; if it fails the user just gets the sign-in screen.
        val setupRequired = runCatching { api.setupStatus("$base/api/setup/status").setupRequired }.getOrDefault(false)
        settings.setServer(url)
        return ServerCheck(base, version.version, setupRequired)
    }

    suspend fun login(username: String, password: String): LoginOutcome {
        val r = api.login(LoginRequest(username.trim(), password, deviceName = device()))
        if (r.mfaRequired) {
            val challenge = r.challenge ?: throw ApiException(0, "missing_challenge", "no challenge")
            return LoginOutcome.MfaRequired(challenge)
        }
        return LoginOutcome.SignedIn(store(r.toSession()).mfaSetupRequired)
    }

    /** Keeps a session that another way of signing in (a passkey) produced, exactly as a password sign-in does. */
    suspend fun signedInWith(session: SessionResponse): LoginOutcome.SignedIn = LoginOutcome.SignedIn(store(session).mfaSetupRequired)

    suspend fun loginMfa(challenge: String, code: String? = null, recoveryCode: String? = null): LoginOutcome.SignedIn {
        val s = api.loginMfa(MfaLoginRequest(challenge, code = code, recoveryCode = recoveryCode))
        return LoginOutcome.SignedIn(store(s).mfaSetupRequired)
    }

    suspend fun setup(token: String, username: String, password: String, displayName: String?): LoginOutcome.SignedIn {
        val s = api.setup(
            SetupRequest(token.trim(), username.trim(), password, displayName?.trim()?.ifEmpty { null }, deviceName = device()),
        )
        return LoginOutcome.SignedIn(store(s).mfaSetupRequired)
    }

    /** `GET /api/invites/:code`. The server never says why an invite is not valid. */
    suspend fun inviteIsValid(code: String): Boolean = api.invite(code.trim()).valid

    suspend fun acceptInvite(code: String, username: String, password: String, displayName: String?): LoginOutcome.SignedIn {
        val s = api.acceptInvite(
            code.trim(),
            AcceptInviteRequest(username.trim(), password, displayName?.trim()?.ifEmpty { null }, deviceName = device()),
        )
        return LoginOutcome.SignedIn(store(s).mfaSetupRequired)
    }

    /** `POST /api/password-resets/:token`. Throws [ApiException] (`invalid_reset_token` for a link that is gone). Does not sign in. */
    suspend fun resetPassword(token: String, newPassword: String) {
        api.resetPassword(token.trim(), ResetPasswordRequest(newPassword))
    }

    /** `GET /api/version` on the saved server, for About and the "server is newer" banner. Null when no server is saved. */
    suspend fun serverVersion(): ServerVersion? {
        val base = settings.currentServer()?.asBase() ?: return null
        return api.version("$base/api/version")
    }

    suspend fun me(): MeResponse = api.me()

    /** Notes whose data this device holds, so a later sign-in as someone else can wipe it. */
    suspend fun rememberAccount(me: MeResponse) = guard.remember(me.id)

    /** The password, or a [passkey] proof instead. */
    suspend fun totpBegin(password: String?, passkey: StepUpProof.Passkey? = null): TotpBeginResponse =
        api.totpBegin(TotpBeginRequest(password.takeIf { passkey == null }, passkey?.body()))

    /** Returns the ten recovery codes. They are shown once. */
    suspend fun totpConfirm(code: String): List<String> = api.totpConfirm(TotpConfirmRequest(code.trim())).recoveryCodes

    /** Ends the session on the server when it can, and always forgets the token here. */
    suspend fun signOut() {
        runCatching { api.logout() }
        tokens.clear()
    }

    /** Forgets the server and the token, for "Change server". */
    suspend fun forgetServer() {
        tokens.clear()
        settings.clearServer()
    }

    private suspend fun store(session: SessionResponse?): SessionResponse {
        val token = session?.token ?: throw ApiException(0, "missing_token", "no token in the response")
        tokens.save(token, session.expiresAt)
        try {
            // Wipes first when this is a different user or server than the stored data belongs to.
            guard.onSignedIn()
        } catch (e: Throwable) {
            tokens.clear()
            throw e
        }
        return session
    }
}
