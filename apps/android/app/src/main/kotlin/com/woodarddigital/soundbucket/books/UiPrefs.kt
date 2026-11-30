package com.woodarddigital.soundbucket.books

import android.content.Context
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import dagger.Binds
import dagger.Module
import dagger.hilt.InstallIn
import dagger.hilt.android.qualifiers.ApplicationContext
import dagger.hilt.components.SingletonComponent
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.map

/** How the Books list lays out: the web's `sb.books.view` key. */
enum class BooksView(val wire: String) {
    GRID("grid"),
    SERIES("series"),
    ;

    companion object {
        fun fromWire(value: String?): BooksView = if (value == "series") SERIES else GRID
    }
}

/** Small per-device screen choices that are not account preferences (and so are not synced). */
interface UiPrefs {
    val booksView: Flow<BooksView>
    suspend fun setBooksView(view: BooksView)
}

private val Context.uiPrefsStore: DataStore<Preferences> by preferencesDataStore(name = "books_ui_prefs")

@Singleton
class DataStoreUiPrefs @Inject constructor(@ApplicationContext private val context: Context) : UiPrefs {
    private val key = stringPreferencesKey("books_view")

    override val booksView: Flow<BooksView> = context.uiPrefsStore.data.map { BooksView.fromWire(it[key]) }

    override suspend fun setBooksView(view: BooksView) {
        context.uiPrefsStore.edit { it[key] = view.wire }
    }
}

@Module
@InstallIn(SingletonComponent::class)
abstract class UiPrefsModule {
    @Binds abstract fun uiPrefs(impl: DataStoreUiPrefs): UiPrefs
}
