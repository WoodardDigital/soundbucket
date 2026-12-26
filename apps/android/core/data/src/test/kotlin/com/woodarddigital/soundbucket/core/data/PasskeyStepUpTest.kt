package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.network.ApiException
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The step-up gate's passkey path, and the pure helpers of [PasskeyRepository]. */
class PasskeyStepUpTest {
    private fun required(vararg factors: String) = ApiException(403, "step_up_required", "x", factors = factors.toList())

    private fun proof(n: Int) = StepUpProof.Passkey("ceremony-$n", JsonObject(mapOf("id" to JsonPrimitive("cred"))))

    /** Hands out proofs in turn, or throws what [next] says. */
    private class FakeSteps(override val supported: Boolean = true) : PasskeyStepUp {
        var calls = 0
        val outcomes = ArrayDeque<() -> StepUpProof.Passkey>()
        override suspend fun proof(): StepUpProof.Passkey {
            calls++
            return outcomes.removeFirst().invoke()
        }
        override suspend fun failureText(e: Throwable): String? =
            if (e.isPasskeyCancel) null else if (e is ApiException) "passkey refused" else "phone failed"
    }

    private suspend fun StepUpGate.prompted(attempt: Int? = null): StepUpPrompt =
        withTimeout(5_000) { prompt.first { it != null && !it.busy && (attempt == null || it.attempt == attempt) }!! }

    @Test fun aPasskeyAloneIsSentInPlaceOfThePasswordAndCode() = runBlocking {
        val steps = FakeSteps().apply { outcomes += { proof(1) } }
        val gate = StepUpGate(steps)
        val seen = mutableListOf<StepUpProof?>()
        val job = async {
            gate.run { p ->
                seen += p
                if (p == null) throw required("password", "totp", "passkey")
                "done"
            }
        }
        val prompt = gate.prompted()
        assertTrue(prompt.passkey)
        assertEquals(listOf(StepUpFactor.Password, StepUpFactor.Totp, StepUpFactor.Passkey), prompt.factors)
        gate.usePasskey()
        assertEquals("done", job.await())
        assertEquals(proof(1), seen.last())
        assertEquals(proof(1).body(), seen.last().toFields().passkey)
        assertNull(proof(1).toFields().currentPassword)
        assertNull(gate.prompt.value)
    }

    @Test fun theOptionIsHiddenWithoutTheFactorOrOnOlderPhones() = runBlocking {
        for ((steps, factors) in listOf(FakeSteps(supported = true) to arrayOf("password"), FakeSteps(supported = false) to arrayOf("password", "passkey"))) {
            val gate = StepUpGate(steps)
            val job = async { runCatching { gate.run { p -> if (p == null) throw required(*factors) else "ok" } } }
            assertFalse(gate.prompted().passkey)
            gate.usePasskey() // ignored: not offered
            assertEquals(0, steps.calls)
            gate.answer(null)
            assertTrue(job.await().exceptionOrNull() is StepUpCancelledException)
        }
        // No passkey support at all (tests, old builds): never offered.
        val gate = StepUpGate()
        val job = async { runCatching { gate.run { p -> if (p == null) throw required("password", "passkey") else "ok" } } }
        assertFalse(gate.prompted().passkey)
        gate.answer(null)
        assertTrue(job.await().exceptionOrNull() is StepUpCancelledException)
    }

    @Test fun aCancelledSheetAsksAgainQuietlyAndARefusedPasskeySaysSo() = runBlocking {
        val steps = FakeSteps().apply {
            outcomes += { throw PasskeyException(PasskeyFailure.Cancelled) }
            outcomes += { proof(2) }
            outcomes += { proof(3) }
        }
        val gate = StepUpGate(steps)
        val sent = mutableListOf<StepUpProof?>()
        val job = async {
            gate.run { p ->
                sent += p
                when (p) {
                    null -> throw required("password", "passkey")
                    proof(2) -> throw ApiException(403, "invalid_passkey", "x")
                    else -> "ok"
                }
            }
        }
        val first = gate.prompted()
        gate.usePasskey()
        val afterCancel = gate.prompted(first.attempt + 1)
        assertNull(afterCancel.error) // a cancel is the person's choice
        gate.usePasskey()
        val afterRefusal = gate.prompted(afterCancel.attempt + 1)
        assertEquals("passkey refused", afterRefusal.error)
        assertTrue(afterRefusal.passkey)
        // Each try fetched its own ceremony.
        gate.usePasskey()
        assertEquals("ok", job.await())
        assertEquals(listOf(null, proof(2), proof(3)), sent)
        assertEquals(3, steps.calls)
    }

    @Test fun aPhoneFailureKeepsThePromptOpenWithItsSentenceAndThePasswordStillWorks() = runBlocking {
        val steps = FakeSteps().apply { outcomes += { throw PasskeyException(PasskeyFailure.NoCredential) } }
        val gate = StepUpGate(steps)
        val job = async { gate.run { p -> if (p == null) throw required("password", "passkey") else p } }
        val first = gate.prompted()
        gate.usePasskey()
        assertEquals("phone failed", gate.prompted(first.attempt + 1).error)
        gate.answer(StepUpProof.Password("pw"))
        assertEquals(StepUpProof.Password("pw"), job.await())
    }

    @Test fun proofsNeverShowTheirContents() {
        assertFalse(proof(9).toString().contains("ceremony-9"))
    }

    @Test fun suggestedNamesFollowTheWebsRule() {
        fun resp(attachment: String?, vararg transports: String) = JsonObject(
            buildMap {
                attachment?.let { put("authenticatorAttachment", JsonPrimitive(it)) }
                put("response", JsonObject(mapOf("transports" to kotlinx.serialization.json.JsonArray(transports.map { JsonPrimitive(it) }))))
            },
        )
        assertEquals("This device", PasskeyRepository.suggestedName(resp("platform", "internal", "hybrid")))
        assertEquals("Security key", PasskeyRepository.suggestedName(resp("cross-platform", "nfc")))
        assertEquals("Passkey", PasskeyRepository.suggestedName(resp("cross-platform", "hybrid")))
        assertEquals("Passkey", PasskeyRepository.suggestedName(resp(null)))
    }

    @Test fun theRelyingPartyIsReadFromEitherKindOfOptions() {
        val auth = StoreJson.json.parseToJsonElement("""{"rpId":"sb.example.com","challenge":"x"}""").jsonObject
        val reg = StoreJson.json.parseToJsonElement("""{"rp":{"name":"SoundBucket","id":"sb.example.com"},"challenge":"x"}""").jsonObject
        assertEquals("sb.example.com", PasskeyRepository.rpIdOf(auth))
        assertEquals("sb.example.com", PasskeyRepository.rpIdOf(reg))
        assertNull(PasskeyRepository.rpIdOf(JsonObject(emptyMap())))
    }

    @Test fun assetLinksMustGrantLoginCredsToThisPackageAndCertificate() {
        val me = AppIdentity("com.woodarddigital.soundbucket", listOf("AA:BB:CC"), "1.0")
        fun links(relations: String, pkg: String, print: String) = StoreJson.json.parseToJsonElement(
            """[{"relation":[$relations],"target":{"namespace":"android_app","package_name":"$pkg","sha256_cert_fingerprints":["$print"]}}]""",
        )
        val both = "\"delegate_permission/common.handle_all_urls\",\"delegate_permission/common.get_login_creds\""
        assertTrue(PasskeyRepository.assetLinksAllow(links(both, me.packageName, "aa:bb:cc"), me))
        assertFalse(PasskeyRepository.assetLinksAllow(links("\"delegate_permission/common.handle_all_urls\"", me.packageName, "AA:BB:CC"), me))
        assertFalse(PasskeyRepository.assetLinksAllow(links(both, me.packageName, "11:22:33"), me))
        assertFalse(PasskeyRepository.assetLinksAllow(links(both, "other.app", "AA:BB:CC"), me))
        assertFalse(PasskeyRepository.assetLinksAllow(StoreJson.json.parseToJsonElement("{}"), me))
    }
}
