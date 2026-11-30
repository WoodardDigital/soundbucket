package com.woodarddigital.soundbucket.core.upload

import java.io.File
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

/** One file of an upload and where its bytes are: what the worker needs to carry on after the app was closed. */
@Serializable
data class ManifestFile(val fileId: String, val name: String, val size: Long, val uri: String)

/**
 * [checkPolls] is how many of [UploadEngine.MAX_POLLS] status checks after `complete` were spent, across WorkManager
 * retries and app restarts, so the bound holds for the upload and not only for one run.
 */
@Serializable
data class UploadManifest(
    val sessionId: String,
    val libraryId: String,
    val label: String,
    val files: List<ManifestFile>,
    val checkPolls: Int = 0,
)

/** Keeps [UploadManifest]s so an interrupted upload resumes without picking the files again. */
interface UploadManifestStore {
    fun save(manifest: UploadManifest)
    fun load(sessionId: String): UploadManifest?
    fun delete(sessionId: String)
    fun all(): List<UploadManifest>
}

/** One JSON file per session under [dir]. */
class FileManifestStore(private val dir: File, private val json: Json = Json { ignoreUnknownKeys = true }) : UploadManifestStore {
    private fun file(id: String) = File(dir, "${id.filter { it.isLetterOrDigit() || it == '-' || it == '_' }}.json")

    override fun save(manifest: UploadManifest) {
        dir.mkdirs()
        file(manifest.sessionId).writeText(json.encodeToString(UploadManifest.serializer(), manifest))
    }

    override fun load(sessionId: String): UploadManifest? =
        file(sessionId).takeIf { it.exists() }?.let { runCatching { json.decodeFromString(UploadManifest.serializer(), it.readText()) }.getOrNull() }

    override fun delete(sessionId: String) {
        file(sessionId).delete()
    }

    override fun all(): List<UploadManifest> =
        dir.listFiles { f -> f.extension == "json" }.orEmpty().mapNotNull {
            runCatching { json.decodeFromString(UploadManifest.serializer(), it.readText()) }.getOrNull()
        }
}

/** What an upload is doing right now. [Paused] waits for a connection (WorkManager retries); [Problem] needs the person. */
enum class RunPhase { Waiting, Sending, Paused, Checking, Done, Problem }

data class UploadRunState(
    val sessionId: String,
    val label: String,
    val phase: RunPhase = RunPhase.Waiting,
    val totalBytes: Long = 0,
    val sentBytes: Long = 0,
    val fileName: String? = null,
    val message: String? = null,
    /** File id to the sentence saying why that file did not go. */
    val failedFiles: Map<String, String> = emptyMap(),
) {
    val fraction: Float get() = if (totalBytes <= 0) 0f else (sentBytes.toFloat() / totalBytes).coerceIn(0f, 1f)
    val active: Boolean get() = phase == RunPhase.Waiting || phase == RunPhase.Sending || phase == RunPhase.Checking
}

/** In-memory progress of the uploads of this process, for the screens and the notification. */
@Singleton
class UploadTracker @Inject constructor() {
    private val _states = MutableStateFlow<Map<String, UploadRunState>>(emptyMap())
    val states: StateFlow<Map<String, UploadRunState>> = _states

    fun put(state: UploadRunState) = _states.update { it + (state.sessionId to state) }

    fun update(sessionId: String, label: String = "", change: (UploadRunState) -> UploadRunState) = _states.update { map ->
        val current = map[sessionId] ?: UploadRunState(sessionId, label)
        map + (sessionId to change(current))
    }

    fun clear(sessionId: String) = _states.update { it - sessionId }
}

/** How a run ended. */
sealed interface UploadOutcome {
    data class Done(val session: com.woodarddigital.soundbucket.core.model.UploadSession) : UploadOutcome

    /** Some files could not be sent; the rest are. The upload stays open for a retry. */
    data class Incomplete(val failed: Map<String, String>) : UploadOutcome

    /** A connection problem or a server hiccup that outlasted the in-run retries: try again later. */
    data object Retry : UploadOutcome

    data object SignIn : UploadOutcome

    data class Failed(val code: String) : UploadOutcome
}

/** What a picked file matched in an open session: the web's `matchFiles`. */
data class ResumeMatch(
    val matched: Map<String, PickedFile>,
    val unmatched: List<PickedFile>,
    val missing: List<com.woodarddigital.soundbucket.core.model.UploadFile>,
)

fun matchFiles(session: com.woodarddigital.soundbucket.core.model.UploadSession, chosen: List<PickedFile>): ResumeMatch {
    val pool = chosen.toMutableList()
    val matched = LinkedHashMap<String, PickedFile>()
    val missing = mutableListOf<com.woodarddigital.soundbucket.core.model.UploadFile>()
    for (sf in session.files) {
        if (!sf.needsBytes) continue
        val i = pool.indexOfFirst { it.name == sf.name && it.size == sf.size }
        if (i < 0) missing += sf else matched[sf.id] = pool.removeAt(i)
    }
    return ResumeMatch(matched, pool, missing)
}
