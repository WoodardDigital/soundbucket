# Screenshot tests

Compose screens are checked as pictures: Robolectric (native graphics) renders them, Roborazzi compares them with the
PNGs committed in `app/src/test/screenshots`. No emulator and no Hilt.

## Add a screen test

Make the screen a stateless composable (state and callbacks as parameters; the Hilt ViewModel wrapper stays separate),
then:

```kotlin
class BooksScreenshotTest : ScreenshotTest() {
    @Test fun books() = screenshots.assertScreen("books") { BooksScreen(fakeState, onBook = {}) }
}
```

`assertScreen(name, themes = ScreenshotTheme.All, size = ScreenSize.Phone, content)` draws the content under each theme
and checks `<name>_modern.png`, `<name>_classic_light.png`, `<name>_classic_dark.png` (a size tag is added for non-phone
sizes, e.g. `<name>_modern_tablet.png`).

- Sizes: `ScreenSize.Phone` (393x851 dp), `ScreenSize.phoneTall(heightDp)` for long screens, `ScreenSize.Tablet`
  (840x1180 dp, `_tablet`). Pass `themes = listOf(...)` to limit the palettes (tablet usually needs two).
- Covers are never fetched in tests; every `SbCover` shows its typographic fallback.
- Time is frozen (`mainClock.autoAdvance = false`) and advanced 600 ms before each capture. For interaction tests use
  `screenshots.show(theme, size) { ... }`, `screenshots.compose` (the Compose test rule) and `screenshots.settle()`.
- Pass fake data as plain values. Keep screens free of `hiltViewModel()` inside the composable under test.
- Examples: `screenshot/KitScreenshotTest.kt`, `screenshot/ShellScreenshotTest.kt`, `shell/ShellNavigationTest.kt`.

## Record and verify

```sh
./gradlew :app:recordRoborazziDebug   # write or update the PNGs, commit them with the change
./gradlew :app:verifyRoborazziDebug   # fail if a picture differs (a diff image goes to app/build/outputs/roborazzi)
./gradlew :app:testDebugUnitTest      # renders only; compares nothing
```

Review the recorded PNGs before committing. A change that moves pixels (a font, an icon, spacing) needs a re-record.
