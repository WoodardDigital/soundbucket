package com.woodarddigital.soundbucket.music

import android.content.Context
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import com.woodarddigital.soundbucket.core.database.dao.AlbumSort
import com.woodarddigital.soundbucket.core.database.dao.TrackSort
import dagger.Module
import dagger.Provides
import dagger.hilt.InstallIn
import dagger.hilt.android.qualifiers.ApplicationContext
import dagger.hilt.components.SingletonComponent
import javax.inject.Singleton
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.map

/**
 * Small app-level UI preferences that live only on this phone (the web keeps them in sessionStorage): the Music
 * overview's album sort and the Songs tab sort. Not synced to the account.
 */
class UiPrefs(private val store: DataStore<Preferences>) {
    val albumSort: Flow<AlbumSort> = store.data.map { p ->
        AlbumSort.entries.firstOrNull { it.name == p[ALBUM_SORT] } ?: AlbumSort.ADDED
    }

    val songSort: Flow<TrackSort> = store.data.map { p ->
        TrackSort.entries.firstOrNull { it.name == p[SONG_SORT] } ?: TrackSort.TITLE
    }

    suspend fun setAlbumSort(sort: AlbumSort) {
        store.edit { it[ALBUM_SORT] = sort.name }
    }

    suspend fun setSongSort(sort: TrackSort) {
        store.edit { it[SONG_SORT] = sort.name }
    }

    private companion object {
        val ALBUM_SORT = stringPreferencesKey("music_album_sort")
        val SONG_SORT = stringPreferencesKey("music_song_sort")
    }
}

private val Context.uiPrefsDataStore: DataStore<Preferences> by preferencesDataStore("ui_prefs")

@Module
@InstallIn(SingletonComponent::class)
object MusicUiPrefsModule {
    @Provides
    @Singleton
    fun uiPrefs(@ApplicationContext context: Context): UiPrefs = UiPrefs(context.uiPrefsDataStore)
}
