package com.woodarddigital.soundbucket.nfc

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.woodarddigital.soundbucket.core.data.AuthRepository
import com.woodarddigital.soundbucket.core.data.MeRepository
import com.woodarddigital.soundbucket.core.player.PlayerClient
import com.woodarddigital.soundbucket.core.player.QueueContext
import dagger.hilt.android.lifecycle.HiltViewModel
import javax.inject.Inject
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.launch

/**
 * Turns a tapped play tag into playback. The activity hands it the tag's link; it checks the account is signed in, finds the
 * item, and asks the player to play it. Anything that stops that is said in [messages] (the activity shows them briefly).
 */
@HiltViewModel
class NfcPlayViewModel internal constructor(
    /** True for a full session: signed in, and not held at the two-factor set-up step. */
    private val signedIn: suspend () -> Boolean,
    itemsProvider: () -> TagItems,
    playerProvider: () -> PlayerClient,
    private val clock: () -> Long = { System.currentTimeMillis() },
) : ViewModel() {
    @Inject constructor(auth: AuthRepository, me: MeRepository, items: dagger.Lazy<RoomTagItems>, player: dagger.Lazy<PlayerClient>) : this(
        { auth.signedIn.first() && me.current().user?.mfaSetupRequired != true }, { items.get() }, { player.get() },
    )

    // Not built until a tag is taken by a signed-in account: building the player client binds the playback service.
    private val items: TagItems by lazy(itemsProvider)
    private val player: PlayerClient by lazy(playerProvider)

    private val _messages = Channel<String>(Channel.BUFFERED)

    /** Short lines for the person ("Sign in to SoundBucket to use this tag"). Kept until the activity is showing. */
    val messages: Flow<String> = _messages.receiveAsFlow()

    private var job: Job? = null
    private var lastLink: PlayLink? = null
    private var lastAt = 0L

    /** Handles a tag's link. Ignores anything that is not a play link. A different link replaces one still being looked up. */
    fun onLink(uri: String?) {
        val link = PlayLink.parse(uri) ?: return
        // Android can deliver one tap twice: the same link again within a moment is the same tap.
        val now = clock()
        if (link == lastLink && now - lastAt < DUPLICATE_MS) return
        lastLink = link
        lastAt = now
        job?.cancel()
        job = viewModelScope.launch { play(link) }
    }

    private fun say(text: String) {
        _messages.trySend(text)
    }

    private suspend fun play(link: PlayLink) {
        if (!signedIn()) return say(NfcText.SignIn)
        when (link.kind) {
            TagKind.Track -> found(items.track(link.id)) { track ->
                // One song on its own: repeat is its own, shuffle is left as the person has it.
                player.playTracks(listOf(track), QueueContext("tracks"), startTrackId = track.id, repeat = link.repeat)
            }
            TagKind.Album -> queue(items.album(link.id), link, NfcText.EmptyAlbum)
            TagKind.Playlist -> queue(likedOr(link), link, NfcText.EmptyPlaylist)
            TagKind.Book -> found(items.book(link.id)) { player.playBook(link.id) }
            TagKind.Sermon -> found(items.sermon(link.id)) { player.playBook(link.id) }
            TagKind.Episode -> found(items.episode(link.id)) { player.playEpisode(link.id) }
        }
    }

    private fun queue(lookup: TagLookup<TagQueue>, link: PlayLink, empty: String) = found(lookup) { q ->
        if (q.tracks.isEmpty()) say(empty)
        else player.playTracks(q.tracks, q.context, shuffle = link.shuffle, repeat = link.repeat)
    }

    private inline fun <T> found(lookup: TagLookup<T>, block: (T) -> Unit) {
        when (lookup) {
            is TagLookup.Found -> block(lookup.value)
            TagLookup.NotFound -> say(NfcText.NotFound)
            TagLookup.Offline -> say(NfcText.Network)
            TagLookup.Failed -> say(NfcText.CouldntPlay)
        }
    }

    /** Liked Songs is a playlist with the id `liked`. */
    private suspend fun likedOr(link: PlayLink): TagLookup<TagQueue> =
        if (link.id == LikedTagId) items.liked() else items.playlist(link.id)
}

private const val DUPLICATE_MS = 2_000L
