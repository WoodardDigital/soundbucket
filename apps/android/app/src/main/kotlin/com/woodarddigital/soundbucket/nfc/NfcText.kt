package com.woodarddigital.soundbucket.nfc

/** Words for NFC play tags, kept apart from the screens so the wording can be tested. */
object NfcText {
    const val ActionLabel = "Write to NFC tag"
    const val HoldTag = "Hold a tag to the back of your phone"
    const val Writing = "Writing. Keep the tag still."
    const val Written = "Tag written"
    const val WrittenNote = "Tap it with your phone unlocked to play this. You need to be signed in to SoundBucket."
    const val NfcOff = "NFC is turned off. Turn it on to write a tag."
    const val OpenNfcSettings = "Open NFC settings"
    const val TrackRepeat = "Repeat this song"
    const val Repeat = "Repeat"
    const val Shuffle = "Shuffle"
    const val OthersCanUse = "Other accounts can use this tag"
    const val OthersHelp = "This is a setting of the playlist, not of one tag. Turning it off stops every tag for this playlist working for other accounts."
    const val OthersOnFailed = "Couldn't turn this on. The tag will work for your account only."
    const val OthersOffFailed = "Couldn't turn this off. Try again."
    const val ResumeNote = "Playback picks up from where you left off."

    // Writing a tag.
    const val ReadOnly = "This tag is locked and can't be written."
    const val Unsupported = "This tag can't be written."
    const val Lost = "The tag moved away too soon. Hold it still and try again."
    const val Failed = "Couldn't write to this tag. Try again."
    const val SetupFailed = "This tag couldn't be set up for writing."
    const val TryAgain = "Try again"
    fun tooSmall(needed: Int) = "This tag is too small. It needs $needed bytes."

    fun failure(r: WriteResult): String = when (r) {
        WriteResult.Written -> ""
        WriteResult.ReadOnly -> ReadOnly
        is WriteResult.TooSmall -> tooSmall(r.needed)
        WriteResult.Lost -> Lost
        WriteResult.Unsupported -> Unsupported
        WriteResult.Failed -> Failed
        WriteResult.SetupFailed -> SetupFailed
    }

    // Tapping a tag.
    const val SignIn = "Sign in to SoundBucket to use this tag"
    const val NotFound = "This tag's item isn't in your library"
    const val Network = "Couldn't reach SoundBucket. Check your connection and tap the tag again."
    const val EmptyAlbum = "This tag's album has no songs"
    const val EmptyPlaylist = "This tag's playlist has no songs"
    const val CouldntPlay = "Couldn't play this tag. Try again."
}
