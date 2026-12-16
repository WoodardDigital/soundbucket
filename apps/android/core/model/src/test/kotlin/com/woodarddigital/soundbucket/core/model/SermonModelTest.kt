package com.woodarddigital.soundbucket.core.model

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The sermons contract (docs/SERMONS.md): lenient decoding of what the server sends. */
class SermonModelTest {
    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true; explicitNulls = false }

    @Test
    fun aListDecodesWithItsFacetsAndIgnoresUnknownKeys() {
        val r = json.decodeFromString<SermonsResponse>(
            """{"items":[{"id":"s1","libraryId":"l","title":"Grace","preacher":{"id":"p1","name":"Pastor Example","extra":1},
            "series":{"id":"r1","name":"Romans","position":2},"preachedOn":"1985-03","durationMs":2520000,
            "coverUrl":"/api/items/s1/cover?size=thumb&v=abc","progress":{"positionMs":10,"durationMs":2520000,"played":false,"updatedAt":5},
            "addedAt":7,"newField":true}],"total":9,
            "facets":{"preachers":[{"id":"p1","name":"Pastor Example","count":9}],
            "series":[{"id":"r1","name":"Romans","preacherId":"p1","count":3}]}}""",
        )
        assertEquals(9, r.total)
        val s = r.items.single()
        assertEquals("Pastor Example", s.preacher?.name)
        assertEquals(2.0, s.series?.position)
        assertEquals("1985-03", s.preachedOn)
        assertEquals("abc", s.coverKey)
        assertEquals(10L, s.progress?.positionMs)
        assertEquals("p1", r.facets.series.single().preacherId)
        assertEquals(9, r.facets.preachers.single().count)
    }

    @Test
    fun everyOptionalFieldMayBeMissingOrNull() {
        val s = json.decodeFromString<SermonSummary>("""{"id":"s","libraryId":"l","title":"T","preacher":null,"series":null,"progress":null,"durationMs":null}""")
        assertNull(s.preacher)
        assertNull(s.series)
        assertNull(s.preachedOn)
        assertNull(s.durationMs)
        assertNull(s.coverKey)
        assertNull(s.progress)
        val empty = json.decodeFromString<SermonsResponse>("""{"items":[],"total":0}""")
        assertTrue(empty.facets.preachers.isEmpty())
        val noPosition = json.decodeFromString<SermonSeriesRef>("""{"id":"r","name":"Romans","position":null}""")
        assertNull(noPosition.position)
    }

    @Test
    fun aDetailCarriesTheBookShapedFiles() {
        val d = json.decodeFromString<SermonDetail>(
            """{"id":"s1","libraryId":"l","title":"T","canDownload":true,
            "files":[{"id":"f1","idx":0,"durationMs":1000,"size":10,"mime":"audio/mpeg","downloadPath":"/api/items/s1/files/f1/download"}]}""",
        )
        assertTrue(d.canDownload)
        assertEquals("f1", d.files.single().id)
        assertEquals("T", d.toSummary().title)
    }

    @Test
    fun theBodyOfAPlayedToggleIsJustTheFlag() {
        assertEquals("""{"played":true}""", json.encodeToString(SermonPlayedRequest.serializer(), SermonPlayedRequest(true)))
        val p = json.decodeFromString<SermonProgress>("""{"positionMs":5,"durationMs":9,"played":true,"updatedAt":3}""")
        assertTrue(p.played)
    }

    /**
     * `GET /api/home` as the server shapes it (packages/api: `HomeResponse`, `SermonHomeCard` = `SermonSummary` + kind,
     * and `HomeCard` for customized rows, apps/server `itemCard`): a nested `series`, `progress.played`, a nullable
     * `preacher`, and a card whose `coverHash` is null.
     */
    private val homeJson = """
        {"continueListening":[
          {"kind":"sermon","id":"s1","libraryId":"lib-s","title":"Grace Abounding",
           "preacher":{"id":"p1","name":"Pastor Example"},
           "series":{"id":"r1","name":"Romans","position":2},
           "preachedOn":"1985-03-10","durationMs":2520000,
           "coverUrl":"/api/items/s1/cover?size=thumb&v=abc","coverHash":"abc",
           "progress":{"positionMs":1260000,"durationMs":2520000,"played":false,"updatedAt":55},"addedAt":7},
          {"kind":"sermon","id":"s2","libraryId":"lib-s","title":"Faith and Works","preacher":null,"series":null,
           "preachedOn":null,"durationMs":null,"coverUrl":null,
           "progress":{"positionMs":2520000,"durationMs":2520000,"played":true,"updatedAt":60},"addedAt":8},
          {"kind":"book","id":"b1","libraryId":"lib-b","title":"A Book","authors":[],"narrators":[],"series":[{"id":"x","name":"Saga","sequence":"1"}],
           "durationMs":1000,"coverHash":null,"addedAt":1,"progress":null}],
         "recentlyAdded":[],"shortcuts":[],"newEpisodes":[],
         "rows":[{"id":"r1","kind":"continue","title":"Continue","items":[
           {"type":"sermon","id":"s1","libraryId":"lib-s","title":"Grace Abounding","subtitle":"Pastor Example",
            "preacher":{"id":"p1","name":"Pastor Example"},"series":{"id":"r1","name":"Romans","position":2},
            "preachedOn":"1985-03-10","durationMs":2520000,"coverUrl":"/api/items/s1/cover?size=thumb&v=abc",
            "coverHash":"abc","coverId":"s1",
            "progress":{"positionMs":252000,"durationMs":2520000,"played":false,"updatedAt":55,"position":252000,"duration":2520000},
            "addedAt":7,"kind":"sermon"},
           {"type":"sermon","id":"s2","title":"Faith and Works","coverHash":null,"coverId":null,
            "progress":{"positionMs":2520000,"durationMs":2520000,"played":true,"updatedAt":60,"position":2520000,"duration":2520000}}]}]}
    """.trimIndent()

    @Test
    fun aServerShapedHomeDecodesItsSermonCards() {
        val home = json.decodeFromString<HomeResponse>(homeJson)
        assertEquals(3, home.continueListening.size)
        val first = home.continueListening[0] as SermonSummary
        assertEquals("Pastor Example", first.preacher?.name)
        assertEquals("Romans", first.series?.name)
        assertEquals(2.0, first.series?.position)
        assertEquals("1985-03-10", first.preachedOn)
        assertEquals("abc", first.coverKey)
        assertEquals(1_260_000L, first.progress?.positionMs)
        assertEquals(false, first.progress?.played)
        val second = home.continueListening[1] as SermonSummary
        assertNull(second.preacher)
        assertNull(second.series)
        assertNull(second.coverKey)
        assertTrue(second.progress!!.played)
        // The book next to them is still a book (its series is a list).
        assertEquals("Saga", (home.continueListening[2] as ItemSummary).series.single().name)
    }

    @Test
    fun aServerShapedCustomizedRowKeepsTheSermonCardAndItsPlayedFlag() {
        val row = json.decodeFromString<HomeResponse>(homeJson).rows!!.single()
        assertEquals(2, row.items.size)
        val open = row.items[0]
        assertEquals("sermon", open.type)
        assertEquals("Pastor Example", open.subtitle)
        assertEquals("s1", open.coverId)
        assertEquals(252_000L, open.progress?.positionMsOrZero)
        assertEquals(false, open.progress?.done)
        val done = row.items[1]
        assertNull(done.coverHash)
        assertEquals(true, done.progress?.done)
    }

    @Test
    fun aSermonHomeCardSurvivesAStoreAndReadBack() {
        // The cached home is stored as JSON and decoded again: the entries must keep their kind.
        val home = json.decodeFromString<HomeResponse>(homeJson)
        val sermon = home.continueListening[0] as SermonSummary
        val encoded = kotlinx.serialization.json.JsonObject(
            json.encodeToJsonElement(SermonSummary.serializer(), sermon).jsonObject + ("kind" to JsonPrimitive("sermon")),
        )
        val back = json.decodeFromString<HomeResponse>("""{"continueListening":[$encoded]}""")
        assertEquals(sermon, back.continueListening.single())
    }
}
