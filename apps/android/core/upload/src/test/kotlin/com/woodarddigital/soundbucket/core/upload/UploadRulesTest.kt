package com.woodarddigital.soundbucket.core.upload

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class UploadRulesTest {
    private val limits = UploadRules.Limits(maxFileBytes = 1000, maxFiles = 3, allowanceBytes = 2000)

    @Test fun chunkMathUsesTheSessionsChunkSize() {
        assertEquals(3, UploadRules.chunkCount(250, 100))
        assertEquals(1, UploadRules.chunkCount(100, 100))
        val last = UploadRules.chunkRange(250, 100, 3)
        assertEquals(200L, last.start)
        assertEquals(50L, last.length)
        assertEquals(listOf(2), UploadRules.missingParts(3, listOf(1, 3)))
    }

    @Test fun musicAcceptsAudioAndOneCover() {
        val v = UploadRules.validate("music", listOf(PickedFile("a", "a.flac", 10), PickedFile("b", "cover.jpg", 10), PickedFile("c", "cover2.png", 10)), limits)
        assertEquals(listOf(null, null, "Only one cover image per upload"), v.perFile)
        assertFalse(v.ok)
    }

    @Test fun booksRejectWavAndOversizeAndEmptyFiles() {
        val v = UploadRules.validate("book", listOf(PickedFile("a", "a.wav", 10), PickedFile("b", "b.m4b", 5000), PickedFile("c", "c.mp3", 0)), limits)
        assertEquals("Not an audiobook file type", v.perFile[0])
        assertTrue(v.perFile[1]!!.startsWith("Too large"))
        assertEquals("This file is empty", v.perFile[2])
    }

    @Test fun tooManyFilesAndAllowanceAreGeneralErrors() {
        val many = (1..4).map { PickedFile("$it", "$it.mp3", 10) }
        assertEquals("Too many files: the limit is 3 per upload.", UploadRules.validate("music", many, limits).general)
        val big = listOf(PickedFile("a", "a.mp3", 900), PickedFile("b", "b.mp3", 900), PickedFile("c", "c.mp3", 900))
        assertTrue(UploadRules.validate("music", big, limits).general!!.startsWith("Not enough storage allowance"))
        assertTrue(UploadRules.validate("music", listOf(PickedFile("a", "a.mp3", 10)), limits).ok)
    }

    @Test fun defaultTitleDropsExtensionAndTrackNumber() {
        assertEquals("The Hobbit", UploadRules.defaultTitle("01 - The Hobbit.m4b"))
        assertEquals("Dune", UploadRules.defaultTitle("Dune.mp3"))
    }
}
