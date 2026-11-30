package com.woodarddigital.soundbucket.core.model

import kotlinx.serialization.DeserializationStrategy
import kotlinx.serialization.KSerializer
import kotlinx.serialization.SerializationException
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.descriptors.SerialDescriptor
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonDecoder
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive

/**
 * Decodes a JSON array of objects that carry a string discriminator field (`kind`, `id`). The server mixes shapes in
 * some lists (home rows, continue listening). An element whose discriminator is unknown (a newer server) is skipped
 * instead of failing the whole response.
 *
 * Decode only: these lists are never sent to the server.
 */
abstract class SkippingListSerializer<T : Any>(
    private val discriminator: String,
    private val byValue: Map<String, DeserializationStrategy<T>>,
    private val whenMissing: String? = null,
) : KSerializer<List<T>> {
    private val delegate = ListSerializer(JsonElement.serializer())
    override val descriptor: SerialDescriptor = delegate.descriptor

    override fun deserialize(decoder: Decoder): List<T> {
        val jsonDecoder = decoder as? JsonDecoder ?: throw SerializationException("JSON only")
        val json: Json = jsonDecoder.json
        return jsonDecoder.decodeJsonElement().jsonArray.mapNotNull { element ->
            val obj = element as? JsonObject ?: return@mapNotNull null
            val value = obj[discriminator]?.jsonPrimitive?.content ?: whenMissing
            value?.let { byValue[it] }?.let { json.decodeFromJsonElement(it, obj) }
        }
    }

    override fun serialize(encoder: Encoder, value: List<T>) {
        throw SerializationException("${this::class.simpleName} is decode only")
    }
}
