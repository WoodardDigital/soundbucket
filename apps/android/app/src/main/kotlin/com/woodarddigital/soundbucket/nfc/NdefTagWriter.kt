package com.woodarddigital.soundbucket.nfc

import android.nfc.FormatException
import android.nfc.NdefMessage
import android.nfc.NdefRecord
import android.nfc.Tag
import android.nfc.TagLostException
import android.nfc.tech.Ndef
import android.nfc.tech.NdefFormatable
import java.io.IOException

/** How a write to a tag ended. */
sealed interface WriteResult {
    data object Written : WriteResult

    /** The tag is locked. */
    data object ReadOnly : WriteResult

    /** The tag holds [capacity] bytes and the link needs [needed]. */
    data class TooSmall(val needed: Int, val capacity: Int) : WriteResult

    /** The tag went out of range, or the write failed half way. */
    data object Lost : WriteResult

    /** Not an NDEF tag, and not one that can be formatted as one. */
    data object Unsupported : WriteResult

    /** Formatting a blank tag to hold the message failed. */
    data object SetupFailed : WriteResult

    /** The tag refused the message. */
    data object Failed : WriteResult
}

/** Builds and writes the tag's one NDEF message: the link, then the record that makes Android open this app. */
object NdefTagWriter {
    /** [packageName] is the running app's own, so a build with another application id opens itself. */
    fun message(link: PlayLink, packageName: String): NdefMessage =
        NdefMessage(arrayOf(NdefRecord.createUri(link.toUri()), NdefRecord.createApplicationRecord(packageName)))

    /** Blocking: call it off the main thread. Always closes the tag connection. */
    fun write(tag: Tag, message: NdefMessage): WriteResult {
        val ndef = Ndef.get(tag)
        val formatable = if (ndef == null) NdefFormatable.get(tag) else null
        return try {
            when {
                ndef != null -> {
                    ndef.connect()
                    val needed = message.toByteArray().size
                    when {
                        !ndef.isWritable -> WriteResult.ReadOnly
                        ndef.maxSize < needed -> WriteResult.TooSmall(needed, ndef.maxSize)
                        else -> { ndef.writeNdefMessage(message); WriteResult.Written }
                    }
                }
                formatable != null -> {
                    formatable.connect()
                    try {
                        formatable.format(message)
                        WriteResult.Written
                    } catch (e: TagLostException) {
                        WriteResult.Lost
                    } catch (e: IOException) {
                        WriteResult.SetupFailed
                    }
                }
                else -> WriteResult.Unsupported
            }
        } catch (e: TagLostException) {
            WriteResult.Lost
        } catch (e: IOException) {
            WriteResult.Lost
        } catch (e: FormatException) {
            WriteResult.Failed
        } catch (e: SecurityException) {
            // The tag was already gone when its connection was used.
            WriteResult.Lost
        } finally {
            runCatching { ndef?.close() }
            runCatching { formatable?.close() }
        }
    }
}
