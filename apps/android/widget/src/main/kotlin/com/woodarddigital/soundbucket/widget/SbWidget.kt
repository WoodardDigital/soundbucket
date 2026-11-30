package com.woodarddigital.soundbucket.widget

import android.content.Context
import android.graphics.Bitmap
import androidx.glance.GlanceId
import androidx.glance.appwidget.GlanceAppWidget
import androidx.glance.appwidget.GlanceAppWidgetReceiver
import androidx.glance.appwidget.SizeMode
import androidx.glance.appwidget.provideContent
import coil3.ImageLoader
import coil3.request.ImageRequest
import coil3.request.SuccessResult
import coil3.request.allowHardware
import coil3.toBitmap
import com.woodarddigital.soundbucket.core.data.BooksRepository
import com.woodarddigital.soundbucket.core.network.CoverSize
import com.woodarddigital.soundbucket.core.network.coverUrl
import com.woodarddigital.soundbucket.core.player.WidgetState
import dagger.hilt.EntryPoint
import dagger.hilt.InstallIn
import dagger.hilt.android.EntryPointAccessors
import dagger.hilt.components.SingletonComponent
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withTimeoutOrNull

@EntryPoint
@InstallIn(SingletonComponent::class)
interface WidgetEntryPoint {
    fun books(): BooksRepository
    fun imageLoader(): ImageLoader
    fun holder(): WidgetStateHolder
}

/**
 * The home-screen widget. It is redrawn only when [GlanceWidgetSink] pushes a new player state (or the system asks: when it is
 * added, resized, or after a reboot); there is no update period. While the player has nothing loaded it shows the newest
 * Continue listening item, read from Room.
 */
abstract class SbWidget(private val size: WidgetSize) : GlanceAppWidget() {
    override val sizeMode: SizeMode = SizeMode.Single

    override suspend fun provideGlance(context: Context, id: GlanceId) {
        val deps = EntryPointAccessors.fromApplication(context.applicationContext, WidgetEntryPoint::class.java)
        val state = deps.holder().state
        val entry = if (state.active) null else runCatching { deps.books().observeHome().first()?.continueListening?.firstOrNull() }.getOrNull()
        val content = WidgetContent.of(state, entry)
        val cover = loadCover(context, deps.imageLoader(), content)
        val actions = widgetActions(context, content)
        provideContent { SbWidgetBody(size, content, cover, actions) }
    }

    companion object {
        /** Covers come from Coil's disk cache when they can (prefetched for downloads), so the widget needs no connection for art it has seen. */
        suspend fun loadCover(context: Context, loader: ImageLoader, content: WidgetContent): Bitmap? {
            val id = content.coverId ?: return null
            return withTimeoutOrNull(COVER_TIMEOUT_MS) {
                val request = ImageRequest.Builder(context).data(coverUrl(id, content.coverHash, CoverSize.Thumb)).size(COVER_PX).allowHardware(false).build()
                (loader.execute(request) as? SuccessResult)?.image?.toBitmap()
            }
        }

        const val COVER_PX = 256
        const val COVER_TIMEOUT_MS = 5_000L
    }
}

class SbWidget4x1 : SbWidget(WidgetSize.Wide4x1)
class SbWidget4x2 : SbWidget(WidgetSize.Tall4x2)

class SbWidget4x1Receiver : GlanceAppWidgetReceiver() {
    override val glanceAppWidget: GlanceAppWidget = SbWidget4x1()
}

class SbWidget4x2Receiver : GlanceAppWidgetReceiver() {
    override val glanceAppWidget: GlanceAppWidget = SbWidget4x2()
}

/** Keeps [WidgetState] between pushes, in memory only: the service pushes Idle when it stops, so nothing stale is persisted. */
@javax.inject.Singleton
class WidgetStateHolder @javax.inject.Inject constructor() {
    @Volatile
    var state: WidgetState = WidgetState.Idle
}
