package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.network.ApiException
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class StepUpGateTest {
    private fun required(vararg factors: String) = ApiException(403, "step_up_required", "x", factors = factors.toList())
    private fun failed(vararg factors: String) = ApiException(403, "step_up_failed", "x", factors = factors.toList())

    private suspend fun StepUpGate.prompted(): StepUpPrompt = withTimeout(5_000) { prompt.first { it != null }!! }

    @Test fun requiredThenPromptThenRetrySucceeds() = runBlocking {
        val gate = StepUpGate()
        val seen = mutableListOf<StepUpProof?>()
        val job = async {
            gate.run { proof ->
                seen += proof
                if (proof == null) throw required("password", "totp")
                "done"
            }
        }
        val p = gate.prompted()
        assertEquals(listOf(StepUpFactor.Password, StepUpFactor.Totp), p.factors)
        assertNull(p.error)
        gate.answer(StepUpProof.Password("hunter2hunter2", "123456"))
        assertEquals("done", job.await())
        assertEquals(listOf(null, StepUpProof.Password("hunter2hunter2", "123456")), seen)
        assertNull(gate.prompt.value) // closed, nothing kept
    }

    @Test fun passwordOnlyAccountsAreAskedForThePasswordOnly() = runBlocking {
        val gate = StepUpGate()
        val job = async { gate.run { proof -> if (proof == null) throw required("password") else proof } }
        assertEquals(listOf(StepUpFactor.Password), gate.prompted().factors)
        gate.answer(StepUpProof.Password("pw"))
        assertEquals(StepUpProof.Password("pw"), job.await())
    }

    @Test fun aWrongAnswerKeepsThePromptOpenWithTheMessageAndAllowsARetry() = runBlocking {
        val gate = StepUpGate()
        var calls = 0
        val job = async {
            gate.run { proof ->
                calls++
                when {
                    proof == null -> throw required("password")
                    (proof as StepUpProof.Password).password == "wrong" -> throw failed("password")
                    else -> "ok"
                }
            }
        }
        val first = gate.prompted()
        gate.answer(StepUpProof.Password("wrong"))
        val second = withTimeout(5_000) { gate.prompt.first { it != null && it.attempt > first.attempt }!! }
        assertEquals("Wrong password or code", second.error)
        assertFalse(second.busy)
        gate.answer(StepUpProof.Password("right"))
        assertEquals("ok", job.await())
        assertEquals(3, calls)
    }

    @Test fun cancelThrowsAndLeavesNothingDone() = runBlocking {
        val gate = StepUpGate()
        var sent = 0
        val job = async {
            try {
                gate.run { proof -> if (proof == null) throw required("password") else { sent++; "x" } }
                false
            } catch (_: StepUpCancelledException) {
                true
            }
        }
        gate.prompted()
        gate.answer(null)
        assertTrue(job.await())
        assertEquals(0, sent)
        assertNull(gate.prompt.value)
    }

    @Test fun otherErrorsPassThroughWithoutAPrompt() = runBlocking {
        val gate = StepUpGate()
        try {
            gate.run<Unit> { throw ApiException(403, "self_target_refused", "x") }
            fail()
        } catch (e: ApiException) {
            assertEquals("self_target_refused", e.code)
        }
        assertNull(gate.prompt.value)
    }

    @Test fun anErrorAfterTheProofClosesThePromptAndIsThrown() = runBlocking {
        val gate = StepUpGate()
        val job = async {
            runCatching { gate.run<Unit> { proof -> throw if (proof == null) required("password") else ApiException(403, "self_target_refused", "x") } }
        }
        gate.prompted()
        gate.answer(StepUpProof.Password("pw"))
        assertEquals("self_target_refused", (job.await().exceptionOrNull() as ApiException).code)
        assertNull(gate.prompt.value)
    }

    @Test fun theProofNeverShowsInItsOwnText() {
        val p = StepUpProof.Password("super-secret-pw", "654321")
        assertFalse(p.toString().contains("super-secret-pw"))
        assertFalse(p.toString().contains("654321"))
    }

    @Test fun proofFieldsOmitTheCodeWhenThereIsNone() {
        assertEquals(com.woodarddigital.soundbucket.core.model.StepUpFields(), (null as StepUpProof?).toFields())
        assertNull(StepUpProof.Password("pw", " ").toFields().totpCode)
        assertEquals("123456", StepUpProof.Password("pw", " 123456 ").toFields().totpCode)
    }
}
