package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.model.PasskeyProofBody
import com.woodarddigital.soundbucket.core.model.StepUpFields
import com.woodarddigital.soundbucket.core.network.ApiException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonObject

/**
 * Step-up: asking the signed-in person to prove it is them again before an action that could take over an account
 * (an admin password or two-factor reset, making an admin). Mirrors the web's `step-up.svelte.ts`. The server answers
 * the first try with 403 `step_up_required` and lists the `factors` it wants; [StepUpGate.run] asks, then repeats the
 * call with the proof.
 *
 * A passkey proof ([StepUpProof.Passkey]) stands in for the password and the code when the server lists the `passkey`
 * factor; the prompt offers it through [StepUpGate.usePasskey]. The callers of [StepUpGate.run] do not change.
 */
sealed interface StepUpProof {
    /** The current password and, when the account has two-factor sign-in, a current authenticator code. */
    data class Password(val password: String, val totpCode: String? = null) : StepUpProof {
        // The proof must never reach a log, a crash report or a test failure message.
        override fun toString() = "StepUpProof.Password(redacted)"
    }

    /** A fresh assertion from `POST /api/me/passkeys/step-up`: single use, tied to this session, good for one action. */
    data class Passkey(val ceremony: String, val response: JsonObject) : StepUpProof {
        override fun toString() = "StepUpProof.Passkey(redacted)"

        fun body() = PasskeyProofBody(ceremony, response)
    }
}

/** What the prompt can ask for (the server's `factors`). */
enum class StepUpFactor { Password, Totp, Passkey }

/** The request fields a proof turns into; empty (`{}`) for no proof, so the server answers with what it needs. */
fun StepUpProof?.toFields(): StepUpFields = when (this) {
    null -> StepUpFields()
    is StepUpProof.Password -> StepUpFields(currentPassword = password, totpCode = totpCode?.trim()?.ifEmpty { null })
    is StepUpProof.Passkey -> StepUpFields(passkey = body())
}

/**
 * Gets a passkey proof for the prompt's "Use a passkey instead" (the app's [PasskeyRepository]). [supported] is false
 * before Android 14, and the prompt then never offers it.
 */
interface PasskeyStepUp {
    val supported: Boolean

    /** Step-up options, then the phone's passkey sheet. Throws [PasskeyException] or [ApiException]. */
    suspend fun proof(): StepUpProof.Passkey

    /** The sentence for a failed passkey step-up (phone side, or the server's 403 `invalid_passkey`); null for a cancel. */
    suspend fun failureText(e: Throwable): String?
}

/** The person closed the prompt: nothing was done, callers drop it silently. Deliberately not a CancellationException. */
class StepUpCancelledException : Exception("step-up cancelled")

/**
 * What the prompt shows. [attempt] changes on every new ask, so the dialog clears its fields after a wrong answer.
 * [passkey]: offer "Use a passkey instead" (the server listed the factor and this phone can do it).
 */
data class StepUpPrompt(
    val factors: List<StepUpFactor>,
    val error: String? = null,
    val busy: Boolean = false,
    val attempt: Int = 0,
    val passkey: Boolean = false,
)

const val WRONG_PROOF_TEXT = "Wrong password or code"

/**
 * One per screen (a view model owns it). [prompt] is what to show, [answer] is what the dialog calls. The password
 * lives only in the proof handed to the retried call and the dialog's own fields; nothing here keeps it.
 */
class StepUpGate(private val passkeys: PasskeyStepUp? = null) {
    private val _prompt = MutableStateFlow<StepUpPrompt?>(null)
    val prompt: StateFlow<StepUpPrompt?> = _prompt

    private sealed interface Answer {
        data class Proof(val proof: StepUpProof) : Answer
        data object UsePasskey : Answer
        data object Cancel : Answer
    }

    private var waiting: CompletableDeferred<Answer>? = null
    private val one = Mutex() // a second step-up waits for the first to finish
    private var attempts = 0

    /** Called by the dialog: a proof to try, or null for Cancel. */
    fun answer(proof: StepUpProof?) = complete(if (proof != null) Answer.Proof(proof) else Answer.Cancel)

    /** Called by the dialog's "Use a passkey instead": the gate gets the proof itself (options, then the phone's sheet). */
    fun usePasskey() {
        if (_prompt.value?.passkey == true) complete(Answer.UsePasskey)
    }

    private fun complete(answer: Answer) {
        val w = waiting ?: return
        waiting = null
        if (answer != Answer.Cancel) _prompt.update { it?.copy(busy = true) }
        w.complete(answer)
    }

    /**
     * Runs [call] without proof. On 403 `step_up_required` it asks for the listed factors and repeats the call with the
     * proof until it works, the person cancels ([StepUpCancelledException]) or it fails for another reason (that error is
     * thrown and the prompt closes). 403 `step_up_failed` keeps the prompt open with [WRONG_PROOF_TEXT]; a failed passkey
     * (403 `invalid_passkey`, or the phone's sheet) keeps it open with the passkey's sentence, and a cancelled sheet
     * simply asks again.
     */
    suspend fun <T> run(call: suspend (StepUpProof?) -> T): T {
        val factors = try {
            return call(null)
        } catch (e: ApiException) {
            if (e.status != 403 || e.code != "step_up_required") throw e
            factorsOf(e)
        }
        return one.withLock { loop(call, factors) }
    }

    private suspend fun <T> loop(call: suspend (StepUpProof?) -> T, start: List<StepUpFactor>): T {
        var factors = start
        var error: String? = null
        try {
            while (true) {
                val proof = when (val a = ask(factors, error)) {
                    Answer.Cancel -> throw StepUpCancelledException()
                    is Answer.Proof -> a.proof
                    Answer.UsePasskey -> try {
                        checkNotNull(passkeys).proof()
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        // The ceremony is single use: the next tap fetches new options.
                        error = passkeys?.failureText(e)
                        continue
                    }
                }
                try {
                    return call(proof)
                } catch (e: ApiException) {
                    if (e.status == 403 && e.code == "step_up_failed") {
                        error = WRONG_PROOF_TEXT
                        if (e.factors != null) factors = factorsOf(e)
                    } else if (e.status == 403 && e.code == "invalid_passkey") {
                        error = passkeys?.failureText(e) ?: WRONG_PROOF_TEXT
                    } else if (e.status == 403 && e.code == "step_up_required") {
                        error = null
                        factors = factorsOf(e)
                    } else {
                        throw e
                    }
                }
            }
        } finally {
            waiting = null
            _prompt.value = null
        }
    }

    private suspend fun ask(factors: List<StepUpFactor>, error: String?): Answer {
        val d = CompletableDeferred<Answer>()
        waiting = d
        val offerPasskey = StepUpFactor.Passkey in factors && passkeys?.supported == true
        _prompt.value = StepUpPrompt(factors, error, busy = false, attempt = ++attempts, passkey = offerPasskey)
        return d.await()
    }

    private fun factorsOf(e: ApiException): List<StepUpFactor> {
        val f = e.factors.orEmpty().mapNotNull {
            when (it) {
                "password" -> StepUpFactor.Password
                "totp" -> StepUpFactor.Totp
                "passkey" -> StepUpFactor.Passkey
                else -> null
            }
        }
        return f.ifEmpty { listOf(StepUpFactor.Password) }
    }
}
