# PWA mockups (approved 2026-11-09)

Approved design for the SoundBucket PWA: dark, cover-art led, bottom tabs by
type (Home, Books, Music, Podcasts, Library). Live canvas:
https://claude.ai/artifact/GmK2eqTAZh1aXthktB5vte

Each `*.dc.html` file is one 390×844 phone screen (Design Component format;
markup plus a small logic class). Treat them as the visual and interaction
reference when building `apps/web`: colours, type (Inter, Space Grotesk,
Fraunces for placeholder covers), spacing, icons and flows. "Preview: …"
links inside screens only toggle review states and are not app features.

- Step 1, listening core: Main, Book, PlayerBook, PlayerMusic
- Step 2, browse: Books, Music, Album, Podcasts, Podcast
- Step 3, sign-in: Login, Totp, Setup, Enrol, Invite
- Step 4, library and admin: Library, Downloads, Upload, Account, AdminUsers

## Themes (approved 2026-11-12)

The two themes and the responsive layout, in `themes/`. Spec: [`../THEMES-SPEC.md`](../THEMES-SPEC.md).
Live canvas: https://claude.ai/artifact/RNr4dDxWgPyYbiJmPdWAkp. Reference for colours, layout and
navigation in each theme. They are plain HTML with inline styles (read the markup for exact values) and,
unlike the phone screens above, not all 390×844; check each file for its size.

- `Main.dc.html`: Classic theme, light (top app bar, drawer, card grids, player bar)
- `MainDark.dc.html`: Classic theme, dark
- `Library.dc.html`: Classic theme, Music library with the uppercase Overview/Artists/Songs tabs
- `Album.dc.html`: Classic theme, album page
- `Phone.dc.html`: Classic theme, phone layout, light
- `PhoneDark.dc.html`: Classic theme, phone layout, dark
- `Account.dc.html`: the theme picker in Library → Account & security

The Modern theme keeps the look of the step 1–4 screens above.
