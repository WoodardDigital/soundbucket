package com.woodarddigital.soundbucket.core.download

import android.app.Application
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import com.woodarddigital.soundbucket.core.network.TokenStore
import dagger.hilt.EntryPoint
import dagger.hilt.InstallIn
import dagger.hilt.android.EntryPointAccessors
import dagger.hilt.components.SingletonComponent
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

@EntryPoint
@InstallIn(SingletonComponent::class)
internal interface DownloadTriggerEntryPoint {
    fun manager(): DownloadManager
    fun auto(): AutoDownloader
    fun tokens(): TokenStore
}

/**
 * The foreground trigger: when the app comes to the foreground (signed in) it re-attaches unfinished work and, on Wi-Fi,
 * evaluates the auto-download rules. Throttled to once per [MIN_GAP_MS] so a user flicking between apps does not cause
 * a burst of requests. No timers, no polling.
 */
object DownloadTriggers {
    const val MIN_GAP_MS = 15L * 60 * 1000
    private val installed = AtomicBoolean(false)
    private val last = AtomicLong(0)

    fun install(app: Application, clock: () -> Long = System::currentTimeMillis) {
        if (!installed.compareAndSet(false, true)) return
        val entry = EntryPointAccessors.fromApplication(app, DownloadTriggerEntryPoint::class.java)
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        ProcessLifecycleOwner.get().lifecycle.addObserver(object : DefaultLifecycleObserver {
            override fun onStart(owner: LifecycleOwner) {
                val now = clock()
                if (now - last.get() < MIN_GAP_MS) return
                last.set(now)
                scope.launch {
                    if (entry.tokens().token() == null) return@launch
                    runCatching {
                        entry.manager().reconcile()
                        entry.auto().reconcileSchedule()
                        entry.auto().run(requireUnmetered = true)
                    }
                }
            }
        })
    }
}
