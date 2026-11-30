package com.woodarddigital.soundbucket.core.database

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import com.woodarddigital.soundbucket.core.database.di.DatabaseModule
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class DatabaseModuleTest {
    @Test
    fun providesAFileDatabaseWithEveryDao() = runBlocking {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val db = DatabaseModule.provideDatabase(context)
        try {
            assertEquals("soundbucket.db", db.openHelper.databaseName)
            assertNotNull(DatabaseModule.bookDao(db))
            assertNotNull(DatabaseModule.outboxDao(db))
            db.syncStateDao().set("k", "v")
            assertEquals("v", db.syncStateDao().get("k"))
            withContext(Dispatchers.IO) { db.clearAllTables() }
            assertEquals(null, db.syncStateDao().get("k"))
        } finally {
            db.close()
            context.deleteDatabase("soundbucket.db")
        }
    }
}
