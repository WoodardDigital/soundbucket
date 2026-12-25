package com.woodarddigital.soundbucket.core.model

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Sharing models, with JSON as the server writes it (docs/API.md "Sharing" and "Playlist links"). */
class ShareModelTest {
    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true; explicitNulls = false }

    private val playlistShare = """{"id":"p1","kind":"playlist","targetId":"pl1","title":"Road trip","subtitle":"12 songs","startMs":0,"endMs":720000,"createdAt":1,"expiresAt":2,"state":"ready","failure":null,"url":"https://x.example/s/tok","path":"/s/tok","playCount":3,"lastPlayedAt":null,"trackCount":12}"""

    @Test fun `a playlist share decodes with its song count`() {
        val s = json.decodeFromString(ShareOut.serializer(), playlistShare)
        assertEquals(ShareKinds.PLAYLIST, s.kind)
        assertEquals(12, s.trackCount)
        assertEquals("pl1", s.targetId)
        assertEquals(0L, s.startMs)
        assertEquals(720_000L, s.endMs)
        assertEquals(ShareStates.READY, s.state)
    }

    @Test fun `other kinds have no song count, null or absent`() {
        val absent = json.decodeFromString(ShareOut.serializer(), """{"id":"s1","kind":"track","targetId":"t1","title":"S","startMs":0,"endMs":30000}""")
        assertNull(absent.trackCount)
        val explicit = json.decodeFromString(ShareOut.serializer(), """{"id":"s1","kind":"track","targetId":"t1","title":"S","startMs":0,"endMs":30000,"trackCount":null}""")
        assertNull(explicit.trackCount)
    }

    @Test fun `the limits carry the playlist cap`() {
        val l = json.decodeFromString(ShareLimits.serializer(), """{"enabled":true,"minMs":5000,"maxMusicMs":60000,"maxSpokenMs":300000,"ttlDays":30,"maxActive":100,"maxPlaylistTracks":200}""")
        assertEquals(200, l.maxPlaylistTracks)
    }

    @Test fun `an older server without the cap means playlist links are off`() {
        val l = json.decodeFromString(ShareLimits.serializer(), """{"enabled":true,"minMs":5000,"maxMusicMs":60000,"maxSpokenMs":300000,"ttlDays":30,"maxActive":100}""")
        assertTrue(l.enabled)
        assertEquals(0, l.maxPlaylistTracks)
        val r = json.decodeFromString(SharesResponse.serializer(), """{"limits":{"enabled":true},"shares":[$playlistShare]}""")
        assertEquals(0, r.limits.maxPlaylistTracks)
        assertEquals("playlist", r.shares.single().kind)
    }

    @Test fun `an admin row decodes a playlist share too`() {
        val r = json.decodeFromString(AdminSharesResponse.serializer(), """{"shares":[{"id":"p1","kind":"playlist","targetId":"liked","title":"Liked Songs","subtitle":"3 songs","startMs":0,"endMs":180000,"state":"ready","trackCount":3,"userId":"u1","username":"sam"}]}""")
        assertEquals(3, r.shares.single().trackCount)
        assertEquals("sam", r.shares.single().username)
    }

    @Test fun `a playlist create body has no range keys at all`() {
        val body = json.encodeToJsonElement(CreateShareRequest.serializer(), CreateShareRequest("playlist", "pl1")).jsonObject
        assertEquals(setOf("kind", "id"), body.keys)
    }

    @Test fun `a clip create body keeps its range`() {
        val body = json.encodeToJsonElement(CreateShareRequest.serializer(), CreateShareRequest("track", "t1", 0, 30_000)).jsonObject
        assertEquals(setOf("kind", "id", "startMs", "endMs"), body.keys)
        assertFalse(body.containsKey("trackCount"))
    }

    @Test fun `the too-long error carries the cap`() {
        val e = json.decodeFromString(ApiErrorEnvelope.serializer(), """{"error":{"code":"playlist_too_long","message":"x","maxTracks":200}}""")
        assertEquals(200, e.error.maxTracks)
    }
}
