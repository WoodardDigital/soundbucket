package com.woodarddigital.soundbucket.core.data

import android.app.Application
import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.util.Log
import androidx.hilt.work.HiltWorker
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import androidx.work.BackoffPolicy
import androidx.work.CoroutineWorker
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequest
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import com.woodarddigital.soundbucket.core.network.TokenStore
import dagger.assisted.Assisted
import dagger.assisted.AssistedInject
import dagger.hilt.EntryPoint
import dagger.hilt.InstallIn
import dagger.hilt.android.EntryPointAccessors
import dagger.hilt.android.qualifiers.ApplicationContext
import dagger.hilt.components.SingletonComponent
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.launch

/**
 * Enqueues the sync as unique work named [UNIQUE_NAME] with a `CONNECTED` constraint.
 *
 * Policy `KEEP`: while a run is queued or running, more requests are no-ops. That is safe because the worker drains
 * the whole outbox (including rows added while it runs; see [SyncEngine.syncNow]) and a failed run retries on its own
 * ([SyncWorker] returns `retry()` a few times). Not expedited: before Android 12 an expedited job needs a foreground
 * notification and it has a quota; a sync that starts within moments of connectivity is enough here.
 */
@Singleton
class SyncScheduler @Inject constructor(@ApplicationContext private val context: Context) : SyncTrigger {
    override fun request() {
        try {
            WorkManager.getInstance(context).enqueueUniqueWork(UNIQUE_NAME, ExistingWorkPolicy.KEEP, workRequest())
        } catch (e: IllegalStateException) {
            // WorkManager is not initialised (a test, or very early start-up). The next trigger will do it.
            Log.w("SoundBucketSync", "WorkManager unavailable: ${e.message}")
        }
    }

    companion object {
        const val UNIQUE_NAME = "sync"
        const val RETRY_DELAY_SECONDS = 30L

        fun workRequest(): OneTimeWorkRequest = OneTimeWorkRequestBuilder<SyncWorker>()
            .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, RETRY_DELAY_SECONDS, TimeUnit.SECONDS)
            .build()
    }
}

/**
 * Runs [SyncEngine.syncNow]. Transient failures ask WorkManager to retry (30 s, 60 s, 120 s), then the run ends
 * successfully: the rows stay in the outbox and the next trigger (foreground, network, a new write) picks them up,
 * so a long WorkManager backoff can never hold a later request back.
 */
@HiltWorker
class SyncWorker @AssistedInject constructor(
    @Assisted context: Context,
    @Assisted params: WorkerParameters,
    private val engine: SyncEngine,
) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result = when (engine.syncNow()) {
        is SyncResult.Retry -> if (runAttemptCount >= MAX_RETRIES) Result.success() else Result.retry()
        // Unauthorized: the session layer signs the user out; Skipped: nothing to sync.
        else -> Result.success()
    }

    companion object {
        const val MAX_RETRIES = 3
    }
}

/** Calls [action] once [delayMs] after the last [poke]. Coalesces a burst of network callbacks into one request. */
internal class Debouncer(
    private val scope: CoroutineScope,
    private val delayMs: Long,
    private val action: suspend () -> Unit,
) {
    private var job: Job? = null

    @Synchronized
    fun poke() {
        job?.cancel()
        job = scope.launch {
            delay(delayMs)
            action()
        }
    }
}

@EntryPoint
@InstallIn(SingletonComponent::class)
internal interface SyncTriggerEntryPoint {
    fun scheduler(): SyncScheduler
    fun gate(): SyncGate
    fun engine(): SyncEngine
    fun tokens(): TokenStore
}

/**
 * Wires the sync triggers from the Application. There is no periodic work and no timer: a sync is requested
 *  - when the app comes to the foreground (process lifecycle `onStart`),
 *  - when the device regains a default network (debounced by [NETWORK_DEBOUNCE_MS]),
 *  - when a token appears (sign-in),
 * and by [OutboxWriter] after each write. Every trigger checks that a token and a server exist first.
 *
 * Call `SyncTriggers.install(this)` from `Application.onCreate` (after Hilt injection is ready).
 */
object SyncTriggers {
    const val NETWORK_DEBOUNCE_MS = 3_000L
    private val installed = AtomicBoolean(false)

    fun install(app: Application) {
        if (!installed.compareAndSet(false, true)) return
        val entry = EntryPointAccessors.fromApplication(app, SyncTriggerEntryPoint::class.java)
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val request: suspend (resetBackoff: Boolean) -> Unit = { reset ->
            if (entry.gate().canSync()) {
                if (reset) entry.engine().resetBackoff()
                entry.scheduler().request()
            }
        }

        ProcessLifecycleOwner.get().lifecycle.addObserver(object : DefaultLifecycleObserver {
            override fun onStart(owner: LifecycleOwner) {
                scope.launch { request(false) }
            }
        })

        val regained = Debouncer(scope, NETWORK_DEBOUNCE_MS) { request(true) }
        app.getSystemService(ConnectivityManager::class.java)?.registerDefaultNetworkCallback(
            object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) = regained.poke()
            },
        )

        scope.launch {
            entry.tokens().hasToken.distinctUntilChanged().filter { it }.collect { request(true) }
        }
    }
}
