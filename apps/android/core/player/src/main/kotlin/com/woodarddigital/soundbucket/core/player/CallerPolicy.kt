package com.woodarddigital.soundbucket.core.player

import android.content.pm.PackageManager
import android.net.Uri
import androidx.media3.common.MediaItem

/** What a controller that connects to [PlaybackService] may do. */
enum class ControllerAccess {
    /** The app itself, or the session's own notification: everything. */
    Own,

    /** Browse, search, queue by media id and the custom commands: a trusted system caller, Android Auto, Assistant. */
    Full,

    /** Play, pause, skip and seek what is already queued. No browse, no search, no queue changes, no custom commands. */
    TransportOnly,
}

/** The answer to a browse or search from a caller. */
enum class BrowseGate {
    Allow,

    /** A trusted caller while nobody is signed in: answered with an authentication error that tells the car to sign in on the phone. */
    SignIn,
    Deny,
}

/** Browse and search: the app always, a trusted caller once signed in (before that it is told to sign in), anyone else never. */
fun browseGate(access: ControllerAccess, signedOut: Boolean): BrowseGate = when (access) {
    ControllerAccess.Own -> BrowseGate.Allow
    ControllerAccess.Full -> if (signedOut) BrowseGate.SignIn else BrowseGate.Allow
    ControllerAccess.TransportOnly -> BrowseGate.Deny
}

/** Player commands, once the caller holds them: the app always, anyone else only while signed in. */
fun playerCommandsAllowed(access: ControllerAccess, signedOut: Boolean): Boolean = access == ControllerAccess.Own || !signedOut

/** Facts about a caller that only the platform can answer. A fake in tests. */
interface CallerVerifier {
    /** True when [uid] belongs to [packageName] (a controller's self-reported package is not trusted by itself). */
    fun uidOwnsPackage(uid: Int, packageName: String): Boolean

    /** SHA-256 of each current signing certificate of [packageName], lower-case hex without separators. Empty when unknown. */
    fun signingCertSha256(packageName: String): Set<String>

    /** True when [packageName] is signed with the platform key (the same certificate as the `android` package). */
    fun signedWithPlatformKey(packageName: String): Boolean
}

/**
 * Who may use the full session and library API besides ourselves and system callers. A package name alone is never
 * enough: the caller must also hold one of these signing certificates (the production keys from the Android media
 * samples' allowed-callers list). System UI is checked against the platform key instead of a pinned hash.
 */
object TrustedCallers {
    const val ANDROID_AUTO = "com.google.android.projection.gearhead"
    const val GOOGLE_APP = "com.google.android.googlequicksearchbox"
    const val SYSTEM_UI = "com.android.systemui"

    val certificates: Map<String, Set<String>> = mapOf(
        ANDROID_AUTO to setOf(
            "fdb00c43dbde8b51cb312aa81d3b5fa17713adb94b28f598d77f8eb89daceedf",
            "1ca8dcc0bed3cbd872d2cb791200c0292ca9975768a82d676b8b424fb65b5295",
        ),
        GOOGLE_APP to setOf(
            "f0fd6c5b410f25cb25c3b53346c8972fae30f8ee7411df910480ad6b2d60db83",
            // Rotated signer used on API 33+ (seen on a Pixel, 2026-11-23).
            "7ce83c1b71f3d572fed04c8d40c5cb10ff75e6d87d9df6fbd53f0468c2905053",
        ),
    )
}

/**
 * Decides how much of the session [packageName] (running as [uid]) may use. Pure apart from [verifier]:
 * 1. the session's own notification controller, or our own package (uid-checked): [ControllerAccess.Own];
 * 2. [isTrusted] (system uid, same uid, or media-control permission): [ControllerAccess.Full];
 * 3. System UI (platform-signed), Android Auto and the Google app (pinned certificates): [ControllerAccess.Full];
 * 4. anyone else: [ControllerAccess.TransportOnly].
 */
fun decideControllerAccess(
    packageName: String,
    uid: Int,
    ownPackage: String,
    isTrusted: Boolean,
    isNotificationController: Boolean,
    verifier: CallerVerifier,
    pinned: Map<String, Set<String>> = TrustedCallers.certificates,
): ControllerAccess {
    if (isNotificationController) return ControllerAccess.Own
    if (packageName == ownPackage && verifier.uidOwnsPackage(uid, packageName)) return ControllerAccess.Own
    if (isTrusted) return ControllerAccess.Full
    if (!verifier.uidOwnsPackage(uid, packageName)) return ControllerAccess.TransportOnly
    if (packageName == TrustedCallers.SYSTEM_UI && verifier.signedWithPlatformKey(packageName)) return ControllerAccess.Full
    val certs = pinned[packageName]
    if (certs != null && verifier.signingCertSha256(packageName).any { it in certs }) return ControllerAccess.Full
    return ControllerAccess.TransportOnly
}

/**
 * Items an own controller (the app) may queue: `sb://` URIs only, whatever else it names is dropped. An item with no URI gets
 * `sb://track/<mediaId>`; a caller-supplied `requestMetadata.mediaUri` is honoured only when it is an `sb://` URI.
 */
fun sanitizeOwnItems(items: List<MediaItem>): List<MediaItem> = items.mapNotNull { item ->
    val uri: Uri? = item.localConfiguration?.uri
    when {
        uri != null -> if (uri.scheme == MediaRef.SCHEME) item else null
        item.mediaId.isEmpty() -> null
        else -> {
            val requested = item.requestMetadata.mediaUri?.takeIf { it.scheme == MediaRef.SCHEME }
            item.buildUpon().setUri(requested ?: MediaRef.Track(item.mediaId).uri).build()
        }
    }
}

/** [CallerVerifier] backed by [PackageManager]. */
class PackageManagerVerifier(private val pm: PackageManager) : CallerVerifier {
    override fun uidOwnsPackage(uid: Int, packageName: String): Boolean =
        runCatching { pm.getPackagesForUid(uid)?.contains(packageName) == true }.getOrDefault(false)

    @Suppress("DEPRECATION")
    override fun signingCertSha256(packageName: String): Set<String> = runCatching {
        val info = pm.getPackageInfo(packageName, PackageManager.GET_SIGNING_CERTIFICATES)
        val signing = info.signingInfo ?: return@runCatching emptySet()
        // With key rotation, the history holds every certificate in the lineage, so a pin on
        // either the original or the rotated key matches. Multiple signers have no history.
        val signers = if (signing.hasMultipleSigners()) {
            signing.apkContentsSigners
        } else {
            signing.signingCertificateHistory
        }
        signers.orEmpty().map { sha256Hex(it.toByteArray()) }.toSet()
    }.getOrDefault(emptySet())

    override fun signedWithPlatformKey(packageName: String): Boolean =
        runCatching { pm.checkSignatures("android", packageName) == PackageManager.SIGNATURE_MATCH }.getOrDefault(false)

    private fun sha256Hex(bytes: ByteArray): String =
        java.security.MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
}
