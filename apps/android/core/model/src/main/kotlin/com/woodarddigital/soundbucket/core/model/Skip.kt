package com.woodarddigital.soundbucket.core.model

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

// Skip segments (YOUTUBE-ADSKIP-SPEC Stage 1). Hand-written from packages/api/src/skip.ts. Categories, modes and
// actions stay Strings so a newer server's extra values never fail a decode.

/** The segment categories, in the order the settings show them. */
object SegmentCategories {
    const val SPONSOR = "sponsor"
    const val SELFPROMO = "selfpromo"
    const val INTRO = "intro"
    const val OUTRO = "outro"
    val all = listOf(SPONSOR, SELFPROMO, INTRO, OUTRO)

    /** The button label while inside a segment (spec 7.1 rule 3). */
    fun skipLabel(category: String): String = when (category) {
        SPONSOR -> "Skip sponsor"
        SELFPROMO -> "Skip promo"
        INTRO -> "Skip intro"
        OUTRO -> "Skip outro"
        else -> "Skip"
    }

    /** The word used in "Skipped sponsor" (the toast after an auto skip). */
    fun noun(category: String): String = when (category) {
        SPONSOR -> "sponsor"
        SELFPROMO -> "promo"
        INTRO -> "intro"
        OUTRO -> "outro"
        else -> "segment"
    }

    /** The settings row title. */
    fun title(category: String): String = when (category) {
        SPONSOR -> "Sponsors"
        SELFPROMO -> "Self-promotion"
        INTRO -> "Intros"
        OUTRO -> "Outros"
        else -> category.replaceFirstChar { it.uppercase() }
    }
}

/** What a member chose for a category. */
object SkipModes {
    const val AUTO = "auto"
    const val BUTTON = "button"
    const val OFF = "off"
    val all = listOf(AUTO, BUTTON, OFF)

    fun label(mode: String): String = when (mode) {
        AUTO -> "Skip automatically"
        BUTTON -> "Show a Skip button"
        OFF -> "Off"
        else -> mode
    }
}

/** [action] is the resolved behaviour for this member: `auto` or `button` (`off` segments are never sent). */
@Serializable
data class EpisodeSegment(
    val id: String,
    val startMs: Long,
    val endMs: Long,
    val category: String,
    val source: String = "sponsorblock",
    val confidence: Double = 1.0,
    val action: String = SkipModes.BUTTON,
)

/**
 * `GET /api/episodes/:id/segments`. [fileId] is null (and [segments] empty) when the episode has no healthy preserved copy.
 * Apply segments only while the playing media is the file with this id.
 */
@Serializable
data class EpisodeSegmentsResponse(
    val fileId: String? = null,
    val durationMs: Long? = null,
    val segments: List<EpisodeSegment> = emptyList(),
)

/** `GET /api/skip-prefs`: [default] is the member's effective default; [shows] holds only shows with an override. */
@Serializable
data class SkipPrefsResponse(
    val default: Map<String, String> = emptyMap(),
    val shows: Map<String, Map<String, String>> = emptyMap(),
)

/** `POST /api/segments/:id/flag`: [kind] is `off` or `report`; [reason] only for a report. */
@Serializable
data class SegmentFlagBody(val kind: String, val reason: String? = null)

@Serializable
data class SegmentFlagResponse(val segmentId: String, val kind: String, val suppressed: Boolean = false)

/** Why a member reports a segment, in the order the sheet lists them (wire value to label). */
object SegmentReportReasons {
    val all = listOf(
        "wrong_place" to "Wrong place",
        "not_an_ad" to "Not an ad",
        "too_long" to "Skips too much",
        "too_short" to "Misses part of it",
        "other" to "Something else",
    )
}

/**
 * The body of `PUT /api/skip-prefs/default` and `/shows/:itemId`: a value sets that category, a null clears it (back to
 * the built-in default, or for a show back to the member's default). Nulls must be written out, so this is a JSON object.
 */
fun skipPrefsBody(changes: Map<String, String?>): JsonObject =
    JsonObject(changes.mapValues<String, String?, JsonElement> { (_, v) -> if (v == null) JsonNull else JsonPrimitive(v) })
