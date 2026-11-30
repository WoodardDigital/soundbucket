package com.woodarddigital.soundbucket.core.model

import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class LegacyThemesTest {
    private val json = Json { ignoreUnknownKeys = true }

    private fun me(body: String): MeResponse =
        json.decodeFromJsonElement(MeResponse.serializer(), LegacyThemes.me(json.parseToJsonElement(body)))

    private val head = """"id":"u1","username":"alice","isAdmin":false,"totpEnabled":false,"mfaSetupRequired":false,"libraries":[]"""

    @Test
    fun aCachedMeFromBeforeTheRenameLoadsWithTheNewNames() {
        val p = me("""{$head,"preferences":{"theme":"gmusic","gmusicScheme":"dark"}}""").preferences
        assertEquals("classic", p?.theme)
        assertEquals("dark", p?.classicScheme)
        assertEquals("modern", me("""{$head,"preferences":{"theme":"spotify"}}""").preferences?.theme)
    }

    @Test
    fun theServersNewValuesParseUnchanged() {
        val p = me("""{$head,"preferences":{"theme":"classic","classicScheme":"light"}}""").preferences
        assertEquals("classic", p?.theme)
        assertEquals("light", p?.classicScheme)
    }

    @Test
    fun theNewKeyWinsAndMissingPreferencesStayMissing() {
        val p = me("""{$head,"preferences":{"classicScheme":"dark","gmusicScheme":"light"}}""").preferences
        assertEquals("dark", p?.classicScheme)
        assertNull(me("""{$head}""").preferences)
    }

    @Test
    fun savedThemeIdsMapForward() {
        assertEquals("modern", LegacyThemes.themeId("spotify"))
        assertEquals("classic", LegacyThemes.themeId("gmusic"))
        assertEquals("classic", LegacyThemes.themeId("classic"))
        assertNull(LegacyThemes.themeId(null))
    }
}
