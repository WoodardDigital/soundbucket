package com.woodarddigital.soundbucket.auth

import android.app.Activity
import android.app.Application
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import androidx.credentials.CreatePublicKeyCredentialRequest
import androidx.credentials.CreatePublicKeyCredentialResponse
import androidx.credentials.CredentialManager
import androidx.credentials.GetCredentialRequest
import androidx.credentials.GetPublicKeyCredentialOption
import androidx.credentials.PublicKeyCredential
import androidx.credentials.exceptions.CreateCredentialCancellationException
import androidx.credentials.exceptions.CreateCredentialInterruptedException
import androidx.credentials.exceptions.CreateCredentialNoCreateOptionException
import androidx.credentials.exceptions.CreateCredentialProviderConfigurationException
import androidx.credentials.exceptions.CreateCredentialUnsupportedException
import androidx.credentials.exceptions.GetCredentialCancellationException
import androidx.credentials.exceptions.GetCredentialInterruptedException
import androidx.credentials.exceptions.GetCredentialProviderConfigurationException
import androidx.credentials.exceptions.GetCredentialUnsupportedException
import androidx.credentials.exceptions.NoCredentialException
import androidx.credentials.exceptions.domerrors.InvalidStateError
import androidx.credentials.exceptions.domerrors.NotAllowedError
import androidx.credentials.exceptions.domerrors.SecurityError
import androidx.credentials.exceptions.publickeycredential.CreatePublicKeyCredentialDomException
import androidx.credentials.exceptions.publickeycredential.GetPublicKeyCredentialDomException
import com.woodarddigital.soundbucket.BuildConfig
import com.woodarddigital.soundbucket.core.data.AppIdentity
import com.woodarddigital.soundbucket.core.data.PasskeyAuthenticator
import com.woodarddigital.soundbucket.core.data.PasskeyException
import com.woodarddigital.soundbucket.core.data.PasskeyFailure
import dagger.hilt.android.qualifiers.ApplicationContext
import java.lang.ref.WeakReference
import java.security.MessageDigest
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.CancellationException

/**
 * The activity on screen, for Credential Manager (it shows its sheet over an Activity). Registered by `SoundBucketApp`.
 * Kept while paused, because the passkey sheet itself pauses it.
 */
@Singleton
class CurrentActivity @Inject constructor() : Application.ActivityLifecycleCallbacks {
    @Volatile private var ref: WeakReference<Activity>? = null

    val activity: Activity? get() = ref?.get()?.takeUnless { it.isFinishing || it.isDestroyed }

    override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) { ref = WeakReference(activity) }
    override fun onActivityStarted(activity: Activity) = Unit
    override fun onActivityResumed(activity: Activity) { ref = WeakReference(activity) }
    override fun onActivityPaused(activity: Activity) = Unit
    override fun onActivityStopped(activity: Activity) = Unit
    override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) = Unit
    override fun onActivityDestroyed(activity: Activity) {
        if (ref?.get() === activity) ref = null
    }
}

/**
 * Passkeys through the platform Credential Manager (`androidx.credentials`, no Play services library). Works with any
 * provider the person has turned on: their screen lock through Google Password Manager, 1Password, Bitwarden, and so on.
 * Only offered on Android 14+ ([isSupported]); every failure becomes a [PasskeyException], so nothing here can crash the
 * app when Credential Manager or a provider is missing.
 */
@Singleton
class CredentialManagerPasskeys @Inject constructor(
    @ApplicationContext private val context: Context,
    private val current: CurrentActivity,
) : PasskeyAuthenticator {
    override val isSupported: Boolean get() = Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE

    override val identity: AppIdentity by lazy {
        AppIdentity(context.packageName, runCatching { signingFingerprints(context) }.getOrDefault(emptyList()), BuildConfig.VERSION_NAME)
    }

    private val manager: CredentialManager by lazy { CredentialManager.create(context) }

    override suspend fun create(requestJson: String): String = guarded {
        val r = manager.createCredential(activity(), CreatePublicKeyCredentialRequest(requestJson))
        (r as? CreatePublicKeyCredentialResponse)?.registrationResponseJson
            ?: throw PasskeyException(PasskeyFailure.Failed, r.javaClass.simpleName)
    }

    override suspend fun get(requestJson: String): String = guarded {
        val r = manager.getCredential(activity(), GetCredentialRequest(listOf(GetPublicKeyCredentialOption(requestJson))))
        (r.credential as? PublicKeyCredential)?.authenticationResponseJson
            ?: throw PasskeyException(PasskeyFailure.Failed, r.credential.javaClass.simpleName)
    }

    private fun activity(): Activity = current.activity ?: throw PasskeyException(PasskeyFailure.Interrupted, "no_activity")

    private suspend fun guarded(block: suspend () -> String): String {
        if (!isSupported) throw PasskeyException(PasskeyFailure.Unsupported)
        return try {
            block()
        } catch (e: CancellationException) {
            throw e
        } catch (e: PasskeyException) {
            throw e
        } catch (e: Throwable) {
            // LinkageError too: a ROM without the platform service must not take the app down.
            if (e is Error && e !is LinkageError) throw e
            throw passkeyException(e)
        }
    }

    companion object {
        /** SHA-256 of each signing certificate, as `AA:BB:...` (the `assetlinks.json` form). */
        fun signingFingerprints(context: Context): List<String> {
            val info = context.packageManager.getPackageInfo(context.packageName, PackageManager.GET_SIGNING_CERTIFICATES)
            val signing = info.signingInfo ?: return emptyList()
            val certs = if (signing.hasMultipleSigners()) signing.apkContentsSigners else signing.signingCertificateHistory
            return certs.orEmpty().map { sig ->
                MessageDigest.getInstance("SHA-256").digest(sig.toByteArray()).joinToString(":") { "%02X".format(it) }
            }
        }
    }
}

/**
 * Maps what Credential Manager throws to what the screens say. Pure, so it is tested on the JVM. Providers report a
 * refused host (the server's `assetlinks.json` does not list this app) either as a DOM `SecurityError` or, in some
 * versions, as an "unknown" error whose message says the RP ID could not be validated.
 */
internal fun passkeyException(e: Throwable): PasskeyException {
    // The library's stable type string: class names are obfuscated in release builds.
    val type = (e as? androidx.credentials.exceptions.GetCredentialException)?.type
        ?: (e as? androidx.credentials.exceptions.CreateCredentialException)?.type
        ?: e.javaClass.name
    val failure = when (e) {
        is GetCredentialCancellationException, is CreateCredentialCancellationException -> PasskeyFailure.Cancelled
        is NoCredentialException -> PasskeyFailure.NoCredential
        is GetCredentialProviderConfigurationException, is CreateCredentialProviderConfigurationException,
        is CreateCredentialNoCreateOptionException, is GetCredentialUnsupportedException, is CreateCredentialUnsupportedException,
        -> PasskeyFailure.NoProvider
        is GetCredentialInterruptedException, is CreateCredentialInterruptedException -> PasskeyFailure.Interrupted
        is GetPublicKeyCredentialDomException -> domFailure(e.domError)
        is CreatePublicKeyCredentialDomException -> domFailure(e.domError)
        else -> if (looksLikeAssociation(e.message)) PasskeyFailure.NotAssociated else PasskeyFailure.Failed
    }
    return PasskeyException(failure, type, e)
}

private fun domFailure(error: androidx.credentials.exceptions.domerrors.DomError): PasskeyFailure = when (error) {
    // A provider's own "no thanks" (and the WebAuthn NotAllowedError for a dismissed sheet) is a cancel, as on the web.
    is NotAllowedError -> PasskeyFailure.Cancelled
    is InvalidStateError -> PasskeyFailure.AlreadyRegistered
    is SecurityError -> PasskeyFailure.NotAssociated
    else -> PasskeyFailure.Failed
}

private fun looksLikeAssociation(message: String?): Boolean {
    val m = message?.lowercase() ?: return false
    return ("rp id" in m && "validat" in m) || "asset link" in m || "assetlinks" in m || "digital asset" in m
}
