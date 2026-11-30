package com.woodarddigital.soundbucket.di

import androidx.test.core.app.ApplicationProvider
import coil3.ImageLoader
import coil3.disk.DiskCache
import java.io.File
import okhttp3.Cache
import okhttp3.OkHttpClient
import okio.Path.Companion.toOkioPath
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class CachesWiperTest {
    @get:Rule val tmp = TemporaryFolder()

    @Test fun signOutEmptiesCoilOkHttpAndAutoCovers() {
        val cacheDir = tmp.newFolder("cache")
        val ctx = ApplicationProvider.getApplicationContext<android.content.Context>()
        val disk = DiskCache.Builder().directory(File(cacheDir, "covers").toOkioPath()).maxSizeBytes(1_000_000).build()
        val loader = ImageLoader.Builder(ctx).diskCache(disk).build()
        disk.openEditor("cover1")!!.apply {
            disk.fileSystem.write(data) { writeUtf8("img") }
            commit()
        }
        disk.openSnapshot("cover1")!!.close()
        val httpCache = Cache(File(cacheDir, "http"), 1_000_000)
        val client = OkHttpClient.Builder().cache(httpCache).build()
        File(cacheDir, "auto-covers").mkdirs()
        File(cacheDir, "auto-covers/abc.jpg").writeText("jpeg")

        wipeCaches(loader, client, cacheDir)

        assertNull(disk.openSnapshot("cover1"))
        assertEquals(0L, disk.size)
        assertEquals(0, httpCache.urls().asSequence().count())
        assertFalse(File(cacheDir, "auto-covers/abc.jpg").exists())
    }
}
