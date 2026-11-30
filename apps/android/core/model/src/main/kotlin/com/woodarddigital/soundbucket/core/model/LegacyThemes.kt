package com.woodarddigital.soundbucket.core.model

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/**
 * The themes were renamed (`spotify` -> `modern`, `gmusic` -> `classic`, `gmusicScheme` -> `classicScheme`). Anything
 * stored before that (a cached `/api/me`, the saved look) still carries the old ids; these map them forward.
 */
object LegacyThemes {
    /** A saved theme id in the new vocabulary; unknown ids pass through. */
    fun themeId(id: String?): String? = when (id) {
        "spotify" -> "modern"
        "gmusic" -> "classic"
        else -> id
    }

    /** A `preferences` object with the old theme id and scheme key renamed. The new key wins when both are present. */
    fun preferences(prefs: JsonObject): JsonObject {
        val out = LinkedHashMap<String, JsonElement>(prefs)
        (out["theme"] as? JsonPrimitive)?.contentOrNull?.let { out["theme"] = JsonPrimitive(themeId(it)) }
        out.remove("gmusicScheme")?.let { old -> if ("classicScheme" !in out) out["classicScheme"] = old }
        return JsonObject(out)
    }

    /** A whole `/api/me` body with its `preferences` normalised. Anything that is not an object is returned as is. */
    fun me(body: JsonElement): JsonElement {
        if (body !is JsonObject) return body
        val prefs = body["preferences"] as? JsonObject ?: return body
        return JsonObject(body + ("preferences" to preferences(prefs)))
    }
}
