package com.woodarddigital.soundbucket.a5

import java.util.concurrent.ConcurrentHashMap
import kotlin.coroutines.CoroutineContext
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Delay
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.InternalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.withTimeout
import org.junit.rules.TestWatcher
import org.junit.runner.Description

/** The first value of a state that satisfies [predicate]; the view models talk to a real (local) server, so we wait for it. */
suspend fun <T> StateFlow<T>.await(predicate: (T) -> Boolean): T = withTimeout(10_000) { first(predicate) }

/**
 * Main runs eagerly, so `viewModelScope` work starts at once and only the HTTP round trip is real.
 *
 * The view models are never cleared by these tests, so work they started (an OkHttp call, an IO hop) could finish after
 * the test and hit `Dispatchers.Main` once it was reset, and kotlinx-coroutines-test then blames whichever test starts
 * next ("uncaught exceptions before the test started"). So the rule remembers every coroutine that ran on Main, cancels
 * them when the test ends (what clearing the view models would do), waits for them to wind down, and only then resets Main.
 */
@OptIn(ExperimentalCoroutinesApi::class, InternalCoroutinesApi::class)
class EagerMainRule : TestWatcher() {
    private val jobs: MutableSet<Job> = ConcurrentHashMap.newKeySet()

    private inner class Tracking(private val inner: CoroutineDispatcher) : CoroutineDispatcher(), Delay by (inner as Delay) {
        override fun isDispatchNeeded(context: CoroutineContext): Boolean {
            context[Job]?.let { jobs += it }
            return inner.isDispatchNeeded(context)
        }

        override fun dispatch(context: CoroutineContext, block: Runnable) = inner.dispatch(context, block)
    }

    override fun starting(description: Description) = Dispatchers.setMain(Tracking(UnconfinedTestDispatcher()))

    override fun finished(description: Description) {
        val running = jobs.toList()
        running.forEach { it.cancel() }
        runBlocking { withTimeoutOrNull(5_000) { running.joinAll() } }
        jobs.clear()
        Dispatchers.resetMain()
    }
}
