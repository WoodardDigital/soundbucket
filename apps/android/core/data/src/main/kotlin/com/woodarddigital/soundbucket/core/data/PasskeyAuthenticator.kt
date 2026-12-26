package com.woodarddigital.soundbucket.core.data

/**
 * The phone's passkey provider (Credential Manager in the app; a fake in tests). It takes the server's `publicKey` options
 * JSON unchanged and returns the authenticator's answer JSON for the server. Every failure is a [PasskeyException].
 */
interface PasskeyAuthenticator {
    /**
     * Passkeys can be offered on this phone: Android 14+ (API 34), where Credential Manager is part of the platform. The
     * app adds no Play services library, so older Android versions never see a passkey button.
     */
    val isSupported: Boolean

    /** What the server needs to recognise this app (its `android:apk-key-hash` origin and `assetlinks.json`). */
    val identity: AppIdentity

    /** Makes a passkey: [requestJson] is `PublicKeyCredentialCreationOptionsJSON`; returns `RegistrationResponseJSON`. */
    suspend fun create(requestJson: String): String

    /** Uses a passkey: [requestJson] is `PublicKeyCredentialRequestOptionsJSON`; returns `AuthenticationResponseJSON`. */
    suspend fun get(requestJson: String): String

    /** For builds and tests without passkeys. */
    object Unsupported : PasskeyAuthenticator {
        override val isSupported = false
        override val identity = AppIdentity("", emptyList(), "")
        override suspend fun create(requestJson: String): String = throw PasskeyException(PasskeyFailure.Unsupported)
        override suspend fun get(requestJson: String): String = throw PasskeyException(PasskeyFailure.Unsupported)
    }
}

/**
 * [signingFingerprints] are the SHA-256 fingerprints of the app's signing certificates, upper-case hex with colons, the
 * way `assetlinks.json` and `SB_ANDROID_CERT_SHA256` write them.
 */
data class AppIdentity(val packageName: String, val signingFingerprints: List<String>, val appVersion: String)

/** Why a passkey ceremony on the phone did not finish. */
enum class PasskeyFailure {
    /** The person closed the sheet: nothing to say. */
    Cancelled,

    /** No passkey for this server is saved with any provider on this phone. */
    NoCredential,

    /** No passkey provider (screen lock, Google Password Manager, 1Password...) is set up or turned on. */
    NoProvider,

    /** The provider already holds a passkey for this account (the server's `excludeCredentials`). */
    AlreadyRegistered,

    /** The provider refused this app for the server's host name: `assetlinks.json` does not list this app's certificate. */
    NotAssociated,

    /** The ceremony was interrupted (the app went to the background, another request started). */
    Interrupted,

    /** Older than Android 14, or Credential Manager is missing. */
    Unsupported,

    /** Anything else. */
    Failed,
}

/** [type] is the provider's exception class name, kept for the error report (never its message, which may hold data). */
class PasskeyException(val failure: PasskeyFailure, val type: String? = null, cause: Throwable? = null) :
    Exception("passkey: $failure${type?.let { " ($it)" } ?: ""}", cause)

/** "Cancelled" is the person's own choice: callers drop it without a message. */
val Throwable.isPasskeyCancel: Boolean get() = (this as? PasskeyException)?.failure == PasskeyFailure.Cancelled

const val PASSKEY_NO_CREDENTIAL_TEXT = "No passkey for this server on this phone. Sign in with your password, then add one in Account."
const val PASSKEY_NO_PROVIDER_TEXT =
    "No passkey provider is set up on this phone. Set a screen lock, or turn on a password manager that offers passkeys " +
        "(such as 1Password or Google Password Manager) in Settings > Passwords, passkeys & accounts."
const val PASSKEY_ALREADY_TEXT = "This phone or password manager already has a passkey for your account."
const val PASSKEY_NOT_LISTED_TEXT =
    "This server doesn't allow this app to use its passkeys yet. Its admin must add this app's signing fingerprint to " +
        "SB_ANDROID_CERT_SHA256. Use your password for now."
const val PASSKEY_INTERRUPTED_TEXT = "The passkey request was interrupted. Try again."
const val PASSKEY_FAILED_TEXT = "Passkeys aren't working for this server on this phone. Use your password."

/** The sentence for a phone-side failure; null for a cancel. */
fun PasskeyFailure.text(): String? = when (this) {
    PasskeyFailure.Cancelled -> null
    PasskeyFailure.NoCredential -> PASSKEY_NO_CREDENTIAL_TEXT
    PasskeyFailure.NoProvider -> PASSKEY_NO_PROVIDER_TEXT
    PasskeyFailure.AlreadyRegistered -> PASSKEY_ALREADY_TEXT
    PasskeyFailure.NotAssociated -> PASSKEY_NOT_LISTED_TEXT
    PasskeyFailure.Interrupted -> PASSKEY_INTERRUPTED_TEXT
    PasskeyFailure.Unsupported, PasskeyFailure.Failed -> PASSKEY_FAILED_TEXT
}
