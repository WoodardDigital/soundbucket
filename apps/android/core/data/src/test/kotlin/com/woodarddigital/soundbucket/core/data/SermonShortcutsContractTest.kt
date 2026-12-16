package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.model.HomeCard
import com.woodarddigital.soundbucket.core.model.HomeResponse
import com.woodarddigital.soundbucket.core.model.ShortcutTile
import com.woodarddigital.soundbucket.core.network.SoundBucketJson
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * The "Jump back in" shortcuts as the server sends them, with a sermon tile next to a book tile. The fixture is
 * verbatim output of `apps/server/test/unit/sermons-review.test.ts` (SB_SERMON_CAPTURE_DIR): a top-level tile
 * `{kind, id, title, coverHash}` and a customized-row card `{type, kind, id, title, coverHash, coverAlbumId, coverId}`.
 */
class SermonShortcutsContractTest : SyncTestBase() {
    private val raw = checkNotNull(javaClass.classLoader?.getResource("sermons-contract/home-shortcuts.json")).readText()
    private val tree = SoundBucketJson.parseToJsonElement(raw).jsonObject
    private val strict = Json { ignoreUnknownKeys = false }

    @Test
    fun theTopLevelTilesDecodeStrictlyAndKeepTheSermonKind() {
        val tiles = tree.getValue("shortcuts").jsonArray.map { strict.decodeFromJsonElement(ShortcutTile.serializer(), it) }
        assertEquals(listOf("sermon", "book"), tiles.map { it.kind })
        assertEquals("Faith", tiles[0].title)
        assertNull(tiles[0].coverHash)
    }

    @Test
    fun theCustomizedRowCardsDecodeAndTheSermonCardIsASermon() {
        val items = tree.getValue("row").jsonObject.getValue("items").jsonArray
            .map { SoundBucketJson.decodeFromJsonElement(HomeCard.serializer(), it) }
        assertEquals(listOf("sermon", "book"), items.map { it.type })
        assertEquals("sermon", items[0].kind)
        assertNull(items[0].coverId)
        assertEquals("Faith", items[0].title)
    }

    @Test
    fun anUnknownTileKindNeverBreaksHome() {
        val home = SoundBucketJson.decodeFromString(
            HomeResponse.serializer(),
            """{"continueListening":[],"recentlyAdded":[],"shortcuts":[{"kind":"newthing","id":"x","title":"T","coverHash":null},""" +
                """{"kind":"sermon","id":"s","title":"S","coverHash":"abc"}],"rows":[{"id":"r","kind":"shortcuts","title":"J","items":""" +
                """[{"type":"futuretype","kind":"futuretype","id":"y","title":"Y"},{"type":"sermon","kind":"sermon","id":"s","title":"S","coverHash":"abc","coverAlbumId":null,"coverId":"s"}]}]}""",
        )
        assertEquals(listOf("newthing", "sermon"), home.shortcuts.map { it.kind })
        // The row keeps the card it cannot name, and the sermon card.
        assertEquals(2, home.rows?.single()?.items?.size)
    }

    @Test
    fun theStoredHomeKeepsTheSermonTileAndNeverMakesABook() = runBlocking {
        routes["/api/home"] = {
            json("""{"continueListening":[],"recentlyAdded":[],"shortcuts":${tree.getValue("shortcuts")},"newEpisodes":[],"rows":[${tree.getValue("row")}]}""")
        }
        val books = RoomBooksRepository(
            itemsApi, db.bookDao(), db.bookmarkDao(), db.progressDao(), db.homeRowDao(), db.albumDao(), db.podcastDao(),
            db.outboxDao(), cache(), time, db.syncStateDao(),
        )
        books.refreshHome(force = true)
        val home = checkNotNull(books.observeHome().first())
        assertNotNull(home.shortcuts.firstOrNull { it.kind == "sermon" })
        assertEquals(listOf("sermon", "book"), checkNotNull(home.rows).single().items.map { it.type })
        assertNull(db.bookDao().getById(home.shortcuts.first { it.kind == "sermon" }.id))
    }
}
