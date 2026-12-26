package com.woodarddigital.soundbucket.core.player

import android.net.Uri
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

private class FakeVerifier(
    val uids: Map<Int, String> = emptyMap(),
    val certs: Map<String, Set<String>> = emptyMap(),
    val platform: Set<String> = emptySet(),
) : CallerVerifier {
    override fun uidOwnsPackage(uid: Int, packageName: String) = uids[uid] == packageName
    override fun signingCertSha256(packageName: String) = certs[packageName].orEmpty()
    override fun signedWithPlatformKey(packageName: String) = packageName in platform
}

class CallerPolicyTest {
    private val own = "com.woodarddigital.soundbucket"
    private val autoCert = TrustedCallers.certificates.getValue(TrustedCallers.ANDROID_AUTO).first()

    private fun decide(pkg: String, uid: Int, v: CallerVerifier, trusted: Boolean = false, notification: Boolean = false) =
        decideControllerAccess(pkg, uid, own, trusted, notification, v)

    @Test fun ourOwnPackageHasEverything() {
        assertEquals(ControllerAccess.Own, decide(own, 1, FakeVerifier(uids = mapOf(1 to own))))
    }

    @Test fun anotherAppClaimingOurPackageNameIsOnlyTransport() {
        assertEquals(ControllerAccess.TransportOnly, decide(own, 2, FakeVerifier(uids = mapOf(1 to own))))
    }

    @Test fun theSessionsOwnNotificationIsOwn() {
        assertEquals(ControllerAccess.Own, decide("android", 1000, FakeVerifier(), notification = true))
    }

    @Test fun trustedCallersGetFullAccess() {
        assertEquals(ControllerAccess.Full, decide("android", 1000, FakeVerifier(), trusted = true))
    }

    @Test fun androidAutoNeedsItsSigningCertificate() {
        val uids = mapOf(5 to TrustedCallers.ANDROID_AUTO)
        assertEquals(ControllerAccess.Full, decide(TrustedCallers.ANDROID_AUTO, 5, FakeVerifier(uids, mapOf(TrustedCallers.ANDROID_AUTO to setOf(autoCert)))))
        // right name, wrong certificate
        assertEquals(ControllerAccess.TransportOnly, decide(TrustedCallers.ANDROID_AUTO, 5, FakeVerifier(uids, mapOf(TrustedCallers.ANDROID_AUTO to setOf("00")))))
        assertEquals(ControllerAccess.TransportOnly, decide(TrustedCallers.ANDROID_AUTO, 5, FakeVerifier(uids)))
    }

    @Test fun theGoogleAppsCertificateDoesNotUnlockOtherPackages() {
        val gsa = TrustedCallers.certificates.getValue(TrustedCallers.GOOGLE_APP).first()
        val v = FakeVerifier(mapOf(7 to "com.evil"), mapOf("com.evil" to setOf(gsa, autoCert)))
        assertEquals(ControllerAccess.TransportOnly, decide("com.evil", 7, v))
    }

    @Test fun aPinnedPackageNameFromTheWrongUidIsRejected() {
        val v = FakeVerifier(mapOf(9 to "com.evil"), mapOf(TrustedCallers.GOOGLE_APP to TrustedCallers.certificates.getValue(TrustedCallers.GOOGLE_APP)))
        assertEquals(ControllerAccess.TransportOnly, decide(TrustedCallers.GOOGLE_APP, 9, v))
    }

    @Test fun systemUiNeedsThePlatformKey() {
        val uids = mapOf(3 to TrustedCallers.SYSTEM_UI)
        assertEquals(ControllerAccess.Full, decide(TrustedCallers.SYSTEM_UI, 3, FakeVerifier(uids, platform = setOf(TrustedCallers.SYSTEM_UI))))
        assertEquals(ControllerAccess.TransportOnly, decide(TrustedCallers.SYSTEM_UI, 3, FakeVerifier(uids)))
    }

    @Test fun everyoneElseIsTransportOnly() {
        assertEquals(ControllerAccess.TransportOnly, decide("com.random.app", 4, FakeVerifier(mapOf(4 to "com.random.app"))))
    }
}

@RunWith(RobolectricTestRunner::class)
class SanitizeOwnItemsTest {
    @Test fun sbUrisPass() {
        val item = MediaItem.Builder().setMediaId("t1").setUri(MediaRef.Track("t1").uri).build()
        assertEquals(listOf(item), sanitizeOwnItems(listOf(item)))
    }

    @Test fun otherSchemesAreDropped() {
        val web = MediaItem.Builder().setMediaId("t1").setUri("https://evil.example/a.mp3").build()
        val file = MediaItem.Builder().setMediaId("t2").setUri("file:///data/data/x").build()
        val content = MediaItem.Builder().setMediaId("t3").setUri("content://other/x").build()
        assertEquals(emptyList<MediaItem>(), sanitizeOwnItems(listOf(web, file, content)))
    }

    @Test fun aRequestedUriIsIgnoredUnlessSb() {
        val evil = MediaItem.Builder().setMediaId("t1")
            .setRequestMetadata(MediaItem.RequestMetadata.Builder().setMediaUri(Uri.parse("https://evil.example/a.mp3")).build()).build()
        assertEquals(MediaRef.Track("t1").uri, sanitizeOwnItems(listOf(evil)).single().localConfiguration!!.uri)
        val sb = MediaItem.Builder().setMediaId("e1")
            .setRequestMetadata(MediaItem.RequestMetadata.Builder().setMediaUri(MediaRef.Episode("e1").uri).build()).build()
        assertEquals(MediaRef.Episode("e1").uri, sanitizeOwnItems(listOf(sb)).single().localConfiguration!!.uri)
    }

    @Test fun anItemWithNoIdAndNoUriIsDropped() {
        assertNull(sanitizeOwnItems(listOf(MediaItem.Builder().setMediaMetadata(MediaMetadata.EMPTY).build())).firstOrNull())
    }

    @Test fun signedOutATrustedCallerIsToldToSignInAndAnyoneElseIsDenied() {
        assertEquals(BrowseGate.SignIn, browseGate(ControllerAccess.Full, signedOut = true))
        assertEquals(BrowseGate.Deny, browseGate(ControllerAccess.TransportOnly, signedOut = true))
        assertEquals(BrowseGate.Deny, browseGate(ControllerAccess.TransportOnly, signedOut = false))
        assertEquals(BrowseGate.Allow, browseGate(ControllerAccess.Own, signedOut = true))
    }

    @Test fun signingInOpensBrowseAndTheCommandsWithoutAReconnect() {
        // the gate is read on every call, so the same Full connection goes from "sign in" to "allow" when the token appears
        assertEquals(BrowseGate.SignIn, browseGate(ControllerAccess.Full, signedOut = true))
        assertEquals(BrowseGate.Allow, browseGate(ControllerAccess.Full, signedOut = false))
        assertEquals(false, playerCommandsAllowed(ControllerAccess.Full, signedOut = true))
        assertEquals(true, playerCommandsAllowed(ControllerAccess.Full, signedOut = false))
        assertEquals(true, playerCommandsAllowed(ControllerAccess.Own, signedOut = true))
        assertEquals(false, playerCommandsAllowed(ControllerAccess.TransportOnly, signedOut = true))
    }
}
