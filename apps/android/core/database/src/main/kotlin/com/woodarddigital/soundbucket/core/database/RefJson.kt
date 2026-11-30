package com.woodarddigital.soundbucket.core.database

import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json

/** An `{id, name}` reference (author, narrator, artist, genre) as stored inside the `*Json` columns. */
@Serializable
data class RefJson(val id: String, val name: String)

/** A book series entry as stored in `BookEntity.seriesJson`. */
@Serializable
data class SeriesJson(val id: String, val name: String, val sequence: String? = null)

/** Encoding of the JSON text columns. Unknown keys are ignored so a later column shape can add fields. */
object EntityJson {
    val json = Json { ignoreUnknownKeys = true; encodeDefaults = true }

    fun refs(list: List<RefJson>): String = json.encodeToString(ListSerializer(RefJson.serializer()), list)
    fun decodeRefs(text: String?): List<RefJson> =
        if (text.isNullOrBlank()) emptyList() else json.decodeFromString(ListSerializer(RefJson.serializer()), text)

    fun series(list: List<SeriesJson>): String = json.encodeToString(ListSerializer(SeriesJson.serializer()), list)
    fun decodeSeries(text: String?): List<SeriesJson> =
        if (text.isNullOrBlank()) emptyList() else json.decodeFromString(ListSerializer(SeriesJson.serializer()), text)

    fun strings(list: List<String>): String = json.encodeToString(ListSerializer(kotlinx.serialization.serializer<String>()), list)
    fun decodeStrings(text: String?): List<String> =
        if (text.isNullOrBlank()) emptyList() else json.decodeFromString(ListSerializer(kotlinx.serialization.serializer<String>()), text)

    /** Names joined with ", ", the value of the `authorsText` / `artistsText` columns. */
    fun namesText(list: List<RefJson>): String = list.joinToString(", ") { it.name }
}
