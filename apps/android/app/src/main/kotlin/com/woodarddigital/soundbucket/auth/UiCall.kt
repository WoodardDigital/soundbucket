package com.woodarddigital.soundbucket.auth

import com.woodarddigital.soundbucket.core.network.ErrorContext
import com.woodarddigital.soundbucket.core.network.userMessage
import kotlinx.coroutines.CancellationException

/** Runs a server call for a screen: loading on, then the error sentence on failure. Cancellation passes through. */
internal suspend inline fun uiCall(
    ctx: ErrorContext,
    setLoading: (Boolean) -> Unit,
    setError: (String?) -> Unit,
    block: () -> Unit,
) {
    setLoading(true)
    setError(null)
    try {
        block()
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        setError(e.userMessage(ctx))
    } finally {
        setLoading(false)
    }
}
