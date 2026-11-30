package com.woodarddigital.soundbucket.music

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.woodarddigital.soundbucket.core.designsystem.SbIcon
import com.woodarddigital.soundbucket.core.designsystem.SbIconView
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.model.RadioSeed
import com.woodarddigital.soundbucket.player.LocalPlayerUi

/**
 * "Start radio" for a seed (a track, album, artist, genre or Liked Songs). Radio asks the server for songs, so while the
 * phone is offline the button is disabled and says why, as on the web. [enabled] is false for an empty list.
 */
@Composable
fun StartRadioButton(seed: RadioSeed, modifier: Modifier = Modifier, enabled: Boolean = true) {
    val c = SbTheme.colors
    val ui = LocalLibraryUi.current
    val player = LocalPlayerUi.current
    val offline = ui.collectOffline()
    val on = enabled && !offline
    Column(modifier) {
        Row(
            Modifier
                .heightIn(min = 44.dp)
                .alpha(if (on) 1f else 0.5f)
                .background(c.chip, RoundedCornerShape(22.dp))
                .clickable(enabled = on, role = Role.Button) { player.startRadio(seed) }
                .padding(horizontal = 16.dp)
                .testTag("start_radio_${seed.type}"),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            SbIconView(SbIcon.Radio, c.text2, size = 20.dp)
            Text("Start radio", color = c.text2, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
        }
        if (offline) Text(RADIO_OFFLINE_HINT, color = c.muted, fontSize = 12.sp, modifier = Modifier.padding(top = 4.dp, start = 4.dp))
    }
}
