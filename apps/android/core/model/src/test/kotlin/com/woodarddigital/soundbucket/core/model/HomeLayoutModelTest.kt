package com.woodarddigital.soundbucket.core.model

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The Customizable Home wire shapes. The server is strict about what it reads, so writes must carry no extra keys. */
class HomeLayoutModelTest {
    // The app's own settings (NetworkFactory.SoundBucketJson).
    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true; explicitNulls = false }

    private fun keys(o: Any, ser: kotlinx.serialization.KSerializer<*>): Set<String> {
        @Suppress("UNCHECKED_CAST")
        val text = json.encodeToString(ser as kotlinx.serialization.KSerializer<Any>, o)
        return json.parseToJsonElement(text).jsonObject.keys
    }

    @Test
    fun aThingPinIsTypeAndId() {
        assertEquals("""{"type":"album","id":"a1"}""", json.encodeToString(Pin.serializer(), Pin.album("a1")))
        assertEquals("""{"type":"library","id":"l1"}""", json.encodeToString(Pin.serializer(), Pin.library("l1")))
    }

    @Test
    fun likedIsJustTheType() {
        assertEquals("""{"type":"liked"}""", json.encodeToString(Pin.serializer(), Pin.liked()))
    }

    @Test
    fun aViewPinIsTypeAndView() {
        assertEquals(
            """{"type":"view","view":"books_in_progress"}""",
            json.encodeToString(Pin.serializer(), Pin.view(HomeView.BOOKS_IN_PROGRESS)),
        )
    }

    @Test
    fun aPinReadFromTheServerKeepsItsKeyAndWritesBackTheSameShape() {
        val liked = json.decodeFromString(Pin.serializer(), """{"type":"liked"}""")
        assertEquals("liked", liked.key)
        val view = json.decodeFromString(Pin.serializer(), """{"type":"view","view":"requests","extra":1}""")
        assertEquals("view:requests", view.key)
        assertEquals("""{"type":"view","view":"requests"}""", json.encodeToString(Pin.serializer(), view))
        assertEquals("album:a1", Pin.album("a1").key)
    }

    @Test
    fun aPinWithoutItsIdCannotBeWritten() {
        val bad = runCatching { json.encodeToString(Pin.serializer(), Pin("book")) }
        assertTrue(bad.isFailure)
    }

    @Test
    fun aPlainRowSendsOnlyIdAndKind() {
        val row = HomeRow("continue", "continue")
        assertEquals("""{"id":"continue","kind":"continue"}""", json.encodeToString(HomeRow.serializer(), row))
    }

    @Test
    fun aRowSendsWhatIsSetAndNothingElse() {
        val row = HomeRow("r1", "recently_added", title = "New", hidden = true, limit = 5)
        assertEquals(setOf("id", "kind", "title", "hidden", "limit"), keys(row, HomeRow.serializer()))
        val pinned = HomeRow("p1", "pinned", pins = listOf(Pin.liked(), Pin.book("b1")))
        assertEquals(
            """{"id":"p1","kind":"pinned","pins":[{"type":"liked"},{"type":"book","id":"b1"}]}""",
            json.encodeToString(HomeRow.serializer(), pinned),
        )
        assertTrue("pins stay off a row that has none", "pins" !in keys(HomeRow("s", "shortcuts"), HomeRow.serializer()))
    }

    @Test
    fun theSaveBodyIsALayoutInsideLayout() {
        val body = HomeLayoutPut(HomeLayout(1, listOf(HomeRow("shortcuts", "shortcuts"))))
        assertEquals("""{"layout":{"version":1,"rows":[{"id":"shortcuts","kind":"shortcuts"}]}}""", json.encodeToString(HomeLayoutPut.serializer(), body))
    }

    @Test
    fun thePinRequestLeavesOutAMissingRowId() {
        assertEquals("""{"pin":{"type":"liked"}}""", json.encodeToString(HomePinRequest.serializer(), HomePinRequest(Pin.liked())))
        assertEquals(
            """{"pin":{"type":"genre","id":"g1"},"rowId":"p1"}""",
            json.encodeToString(HomePinRequest.serializer(), HomePinRequest(Pin.genre("g1"), "p1")),
        )
    }

    @Test
    fun theLayoutAnswerDecodesWithAndWithoutUpdatedAt() {
        val a = json.decodeFromString(
            HomeLayoutResponse.serializer(),
            """{"layout":{"version":1,"rows":[{"id":"x","kind":"pinned","pins":[{"type":"liked"}]}]},"isDefault":false,"updatedAt":99}""",
        )
        assertEquals(99L, a.updatedAt)
        assertEquals(listOf(Pin.liked()), a.layout.rows.single().pins)
        val b = json.decodeFromString(HomeLayoutResponse.serializer(), """{"layout":{"version":1,"rows":[]},"isDefault":true,"updatedAt":null}""")
        assertNull(b.updatedAt)
        assertTrue(b.isDefault)
    }

    @Test
    fun theDefaultLayoutIsTodaysFourRows() {
        assertEquals(listOf("shortcuts", "continue", "new_episodes", "recently_added"), HomeLayout.default().rows.map { it.kind })
    }

    private val base = """"continueListening":[],"recentlyAdded":[],"shortcuts":[],"newEpisodes":[]"""

    @Test
    fun homeWithoutRowsHasNullRows() {
        val home = json.decodeFromString(HomeResponse.serializer(), "{$base}")
        assertNull(home.rows)
        assertEquals(emptyList<ShortcutTile>(), home.shortcuts)
    }

    @Test
    fun homeWithRowsDecodesThemInOrderAndIgnoresWhatItDoesNotKnow() {
        val home = json.decodeFromString(
            HomeResponse.serializer(),
            """{$base,"rows":[
              {"id":"s","kind":"shortcuts","title":"Jump back in","items":[
                 {"type":"album","id":"a1","title":"Nocturnes","subtitle":"Chopin","coverHash":"h","coverId":"a1","future":{"x":1}},
                 {"type":"liked","id":null,"title":"Liked songs"}]},
              {"id":"c","kind":"continue_books","title":"Continue books","items":[
                 {"type":"book","id":"b1","title":"Dracula","coverId":"b1","progress":{"position":10,"duration":100,"positionMs":10,"durationMs":100,"updatedAt":5}}]},
              {"id":"p","kind":"pinned","title":"Pinned","items":[
                 {"type":"view","id":null,"view":"requests","title":"Requests"},
                 {"type":"library","id":"l1","kind":"music","title":"Music"},
                 {"type":"mystery","id":"z","title":"Newer server"}]}
            ]}""",
        )
        val rows = home.rows!!
        assertEquals(listOf("s", "c", "p"), rows.map { it.id })
        assertEquals("Jump back in", rows[0].title)
        assertEquals(listOf("album", "liked"), rows[0].items.map { it.type })
        assertNull(rows[0].items[1].id)
        assertEquals("a1", rows[0].items[0].coverId)
        assertEquals(10L, rows[1].items[0].progress?.positionMsOrZero)
        assertEquals(100L, rows[1].items[0].progress?.durationMsOrZero)
        assertEquals("view:requests", rows[2].items[0].pinKey)
        assertEquals("music", rows[2].items[1].kind)
        // A type this app does not know is still a card (the app decides not to draw it).
        assertEquals("mystery", rows[2].items[2].type)
    }

    @Test
    fun aRowOrCardThatDoesNotDecodeIsDroppedNotFatal() {
        val home = json.decodeFromString(
            HomeResponse.serializer(),
            """{$base,"rows":[
              {"id":"ok","kind":"recently_added","title":"R","items":[{"type":"book","id":"b","title":"B"},{"id":"no-type","title":"x"},{"type":"book","id":["bad"],"title":"y"}]},
              {"kind":"continue","title":"no id","items":[]}
            ]}""",
        )
        val rows = home.rows!!
        assertEquals(listOf("ok"), rows.map { it.id })
        assertEquals(listOf("b"), rows[0].items.map { it.id })
    }

    @Test
    fun existingFieldsOfHomeAreUnchangedByRows() {
        val withRows = json.decodeFromString(HomeResponse.serializer(), """{$base,"rows":[]}""")
        assertEquals(emptyList<HomeResolvedRow>(), withRows.rows)
        val text = json.encodeToString(JsonObject.serializer(), json.parseToJsonElement("{$base}").jsonObject)
        assertTrue(text.contains("continueListening"))
    }
}
