package com.woodarddigital.soundbucket.nfc

import com.woodarddigital.soundbucket.core.player.RepeatChoice
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** The whole message has to fit the smallest common tag, an NTAG213, which holds 137 bytes of NDEF. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class NdefSizeTest {
    private val uuid = "123e4567-e89b-12d3-a456-426614174000"
    private val appId = "com.woodarddigital.soundbucket"

    @Test fun `the worst case for a UUID id fits an NTAG213`() {
        var worst = 0
        for (kind in TagKind.entries) for (repeat in RepeatChoice.entries) for (shuffle in listOf(false, true)) {
            val size = NdefTagWriter.message(PlayLink(kind, uuid, repeat, shuffle), appId).toByteArray().size
            worst = maxOf(worst, size)
            assertTrue("$kind $repeat $shuffle is $size bytes", size <= NTAG213_BYTES)
        }
        println("worst-case NDEF message: $worst bytes")
    }

    @Test fun `a track link still fits with a longer package name`() {
        val size = NdefTagWriter.message(PlayLink(TagKind.Track, uuid, RepeatChoice.One), "$appId.debug").toByteArray().size
        assertTrue("$size bytes", size <= NTAG213_BYTES)
    }

    @Test fun `the message holds the link and then the app record`() {
        val message = NdefTagWriter.message(PlayLink(TagKind.Track, uuid, RepeatChoice.One), appId)
        assertEquals(2, message.records.size)
        assertEquals("soundbucket://play/track/$uuid?repeat=one", message.records[0].toUri().toString())
        assertEquals(appId, String(message.records[1].payload))
    }

    private companion object {
        const val NTAG213_BYTES = 137
    }
}
