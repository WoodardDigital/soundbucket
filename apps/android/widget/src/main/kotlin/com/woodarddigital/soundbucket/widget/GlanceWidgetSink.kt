package com.woodarddigital.soundbucket.widget

import android.content.Context
import androidx.glance.appwidget.GlanceAppWidget
import androidx.glance.appwidget.GlanceAppWidgetManager
import androidx.glance.appwidget.updateAll
import com.woodarddigital.soundbucket.core.player.WidgetState
import com.woodarddigital.soundbucket.core.player.WidgetStateSink
import dagger.Binds
import dagger.Module
import dagger.hilt.InstallIn
import dagger.hilt.android.qualifiers.ApplicationContext
import dagger.hilt.components.SingletonComponent
import dagger.multibindings.IntoSet
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

/**
 * Where the player service's pushes land. It remembers the state and redraws the widgets that are on a home screen; with none
 * placed, a push costs one map lookup and no redraw. This is the only way the widget is refreshed from playback.
 */
@Singleton
class GlanceWidgetSink @Inject constructor(
    @ApplicationContext private val context: Context,
    private val holder: WidgetStateHolder,
) : WidgetStateSink {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    override fun push(state: WidgetState) {
        holder.state = state
        scope.launch {
            val manager = GlanceAppWidgetManager(context)
            for (widget in listOf<GlanceAppWidget>(SbWidget4x1(), SbWidget4x2())) {
                if (manager.getGlanceIds(widget.javaClass).isNotEmpty()) runCatching { widget.updateAll(context) }
            }
        }
    }
}

@Module
@InstallIn(SingletonComponent::class)
abstract class WidgetBindsModule {
    @Binds @IntoSet abstract fun sink(impl: GlanceWidgetSink): WidgetStateSink
}
