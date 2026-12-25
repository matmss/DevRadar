# Spec 15: Green and blue palette for web and mobile

Status: delivered (PR #134, `9102dc7`, 2026-12-25). Decided 2026-12-24; revised 2026-12-25 after the QA review (QA-PAL-1 to QA-PAL-7). User decisions in section 11.

## 1. Problem and value

The user's request: "Change the palette scheme to green (#106902) as main color and blue (#023c69) as secondary, instead of the purple for buttons and links, keep the greys and red".

Both clients use purple. There is no theme file and every colour is hard-coded.

Value:
- Web and mobile carry the new identity.
- The next palette change is one edit per app.

## 2. User stories

- **US-1 (web).** As a web user, I want buttons in green and links in blue, so that the product has its new identity. (AC-1 to AC-5, AC-19)
- **US-2 (mobile).** As a mobile user, I want the header, buttons and indicators in the new colours on iOS and Android, so that the app matches the web. (AC-6 to AC-12)
- **US-3 (accessibility).** As any user, I want text and controls to stay readable and destructive actions to stay red, so that the new colours cost nothing in clarity. (AC-11, AC-13)
- **US-4 (maintenance).** As the product owner, I want the brand colours in one place per app and a check against purple coming back, so that future changes are cheap and complete. (AC-14 to AC-18)

Suggested priority: US-1 and US-2 first, with US-3 and US-4 in the same PR. All four ship together.

## 3. Functional requirements

- **FR-P1.** Web filled buttons ("Salvar", "Atualizar", and "Tentar novamente" on the unavailable screen since the 2026-12-25 decision) shall use primary, with primary hover on pointer hover. "Entrar com GitHub" keeps GitHub's dark (section 5).
- **FR-P2.** Web links and text buttons (dev profile link, "Sair" in the header and on the unavailable screen) shall use secondary. Those that have a hover today (profile link, header "Sair") shall use secondary hover.
- **FR-P3.** The web browser theme colour (`index.html` `theme-color` and `manifest.json` `theme_color`) shall be `#106902`.
- **FR-P4.** The mobile navigation header and status bar background shall use primary. Header text and controls stay white.
- **FR-P5.** Mobile filled buttons, the sign-in brand icon and all coloured spinners shall use primary. This includes the map screen, the sign-in and unavailable screens, the nearby list, "Meu perfil" and the no-profile banner.
- **FR-P6.** Mobile text buttons and outlined buttons (border and label) shall use secondary.
- **FR-P7.** Tech chips on "Meu perfil" shall have the primary tint background, and their remove "×" shall use secondary.
- **FR-P8.** New UI follows this rule: filled = primary; text, link or outline = secondary; destructive = the existing red.

## 4. Non-functional requirements

- **NFR-P1 (contrast).** Every enabled pair in the first table of section 8 shall meet WCAG 2.x AA: 4.5:1 for text, 3:1 for large text and UI components.
- **NFR-P2 (one source per app).** Mobile has one theme constants module in `dev/mobile/src`, read by `src/` and `App.js`. Web has CSS custom properties on `:root` in `Global.css`, used by the other stylesheets. `index.html` and `manifest.json` cannot read them and keep the literal value. Only the tokens of section 7 go there; greys and red stay where they are. The two apps stay independent (no shared package).
- **NFR-P3 (no-purple guard).** A unit test per app (web Vitest, mobile Jest, both already run on every PR) shall fail, case-insensitively, on `#7D40E7`, `#8E4DFF`, `#6931CA`, `#5A2EA6`, `#5B2DB3` or `#EFE6FF`:
  - web: `dev/web/src`, `dev/web/index.html`, text files in `dev/web/public`;
  - mobile: `dev/mobile/src`, `dev/mobile/App.js`.
  
  The failure names the file and the value.

  Since the 2026-12-25 decision (QA-PAL-3), each guard catches these spellings of a banned value, in any letter case, in every file type (CSS, JS, JSX, HTML, JSON, SVG and so on): hex, also with an alpha pair after it (`#7D40E7FF`); `rgb()` and `rgba()` with commas or spaces and any spacing (`rgb(125, 64, 231)`, `rgba( 125 64 231 / 50% )`); the hex numbers `0xRRGGBBAA` with any alpha (how React Native reads a numeric colour, `@react-native/normalize-colors`; QA-PAL-6), `0xRRGGBB` and `0xAARRGGBB` (`processColor`'s native output); and, on mobile only, the decimal values of `0xRRGGBBFF` and `0xFFRRGGBB`, as whole numbers only (never inside a longer number or a decimal fraction such as the coordinate `-23.146537`; QA-PAL-7). The web guard has no decimal spellings (CSS and the DOM take no numeric colours). The same spellings of a section 7 token outside its theme source fail AC-16. Text files are read as UTF-8, or as UTF-16 when they start with a byte order mark; a file with a text extension that is neither fails the guard instead of being skipped, and other files that are not UTF-8 (icons, logos) are skipped as binary. Further guard rules (QA-PAL-1, QA-PAL-2): on web a `--color-*` custom property may be defined only on `Global.css`'s `:root` (anywhere else, in CSS or JS, only read with `var()`), and every `var(--...)` in CSS or JS must name a defined token; on mobile every `colors.<name>` and `colors['<name>']` (also with `?.`) must name a token of the theme module, and a computed `colors[expression]` fails. What the guards do not catch is in section 10.2.
- **NFR-P4 (colour only).** No change to layout, spacing, fonts, copy, behaviour, testIDs or accessibility labels. No new dependency and no native change.

## 5. Scope

In scope: every purple in `dev/web/` and `dev/mobile/` (including `App.js` and everything spec 14 added), the web theme colour, the theme sources and the unit tests of NFR-P3.

Out of scope:
- Greys, black, white, and the error and destructive red (`#C0392B`, with its web tints `#fdf3f2` and `#f2c4bf`): unchanged.
- The success greens (`#2e7d32` web, `#1E7E34` mobile): unchanged.
- The web GitHub sign-in button (`#24292e`, hover `#000`): keeps GitHub's dark colour.
- Map tiles, default markers and callouts, system dialogs, the GitHub WebView.
- App icons, splash, favicon and web logos.
- Android resource files and iOS native files. `dev/mobile/android/app/src/main/res/values/colors.xml` sets `colorPrimary` to `#023c69`: that is the Expo prebuild template's default, equal to secondary by coincidence, not a brand use, and stays as generated (QA-PAL-4).
- Adding web focus outlines (`Global.css` removes them today with `outline: 0`; a separate follow-up).
- Dark mode.

## 6. Colour inventory and role table

Line numbers are as of `main` at 61672f3. Mobile paths are relative to `dev/mobile/`, web paths to `dev/web/`.

### 6.1 Web

| File:line | Element | Role | Today | New |
|---|---|---|---|---|
| `src/Sidebar.css:55` | Profile form submit ("Salvar", "Atualizar") | filled button | `#7D40E7` | primary |
| `src/Sidebar.css:66` | Its hover | filled button hover | `#6931CA` | primary hover |
| `src/components/SessionUser/styles.css:28` | "Sair" in the signed-in header | text button | `#7D40E7` | secondary |
| `src/components/SessionUser/styles.css:35` | Its hover | text button hover | `#6931CA` | secondary hover |
| `src/components/SignIn/styles.css:58` | "Sair" on the unavailable screen (`.session-unavailable-sign-out`) | text button | `#7D40E7` | secondary |
| `src/components/SessionUnavailable/index.jsx:11`, new class `.session-unavailable-retry` in `src/components/SignIn/styles.css` | "Tentar novamente" on the unavailable screen (2026-12-25 decision; it shared `.sign-in-button` with "Entrar com GitHub" and keeps its shape) | filled button and its hover | `#24292e`, hover `#000` | primary, primary hover |
| `src/components/DevItem/styles.css:44` | Dev profile link | link | `#8E4DFF` | secondary |
| `src/components/DevItem/styles.css:50` | Its hover | link hover | `#5A2EA6` | secondary hover |
| `index.html:7` | `theme-color` | browser theme | `#000000` | `#106902` |
| `public/manifest.json:23` | `theme_color` | browser theme | `#000000` | `#106902` |

`public/manifest.json:24` `background_color` `#ffffff` is unchanged.

### 6.2 Mobile

| File:line | Element | Role | Today | New |
|---|---|---|---|---|
| `App.js:10` | Status bar background | header | `#7D40E7` | primary (content stays light) |
| `src/routes.js:87` | Navigation header, all screens | header | `#7D40E7` | primary (tint at line 84 stays `#FFF`) |
| `src/routes.js:54` | Session loading | spinner | `#7D40E7` | primary |
| `src/pages/SignIn.js:16` | Location icon | brand icon | `#7D40E7` | primary |
| `src/pages/SignIn.js:70` | "Entrar com GitHub"; "Tentar novamente" on the unavailable screen (shared style) | filled button | `#8E4DFF` | primary |
| `src/pages/SignIn.js:87` | "Sair" on the unavailable screen (`SessionUnavailable.js` uses this style) | text button | `#7D40E7` | secondary |
| `src/pages/Main.js:365` | Locating | spinner | `#8E4DFF` | primary |
| `src/pages/Main.js:558` | Search button | filled button | `#8E4DFF` | primary |
| `src/pages/Main.js:586` | "Abrir configurações"; "Tentar novamente" when not blocked | filled button | `#8E4DFF` | primary |
| `src/pages/Main.js:601` | "Tentar novamente" when blocked, border | outlined button | `#8E4DFF` | secondary |
| `src/pages/Main.js:606` | Same button, label | outlined button | `#8E4DFF` | secondary |
| `src/pages/Main.js:635` | "Ver lista" / "Ver mapa" | filled button | `#8E4DFF` | primary |
| `src/components/NearbyList.js:122` | "Ver perfil" | filled button | `#8E4DFF` | primary |
| `src/components/ProfileBanner.js:69` | "Criar perfil" | filled button | `#8E4DFF` | primary |
| `src/components/ProfileBanner.js:87` | "Agora não", border | outlined button | `#8E4DFF` | secondary |
| `src/components/ProfileBanner.js:92` | "Agora não", label | outlined button | `#8E4DFF` | secondary |
| `src/components/TechChips.js:162` | "Adicionar" | filled button | `#8E4DFF` | primary |
| `src/components/TechChips.js:201` | Chip background | tint | `#EFE6FF` | primary tint |
| `src/components/TechChips.js:218` | Chip remove "×" | text button | `#5B2DB3` | secondary |
| `src/pages/MyProfile.js:596` | Loading the profile | spinner | `#8E4DFF` | primary |
| `src/pages/MyProfile.js:673` | Reading the location | spinner | `#8E4DFF` | primary |
| `src/pages/MyProfile.js:829` | "Salvar" / "Atualizar", "Abrir configurações", load retry | filled button | `#8E4DFF` | primary |
| `src/pages/MyProfile.js:846` | Outlined buttons, border: location retry, "Usar minha localização atual", "Usar o centro do mapa", conflict "Sair", delete "Cancelar" | outlined button | `#8E4DFF` | secondary |
| `src/pages/MyProfile.js:851` | Same buttons, label | outlined button | `#8E4DFF` | secondary |

### 6.3 Red, unchanged (added by spec 14 delivery 2)

| File:line | Element |
|---|---|
| `src/pages/MyProfile.js:863`, `868` | "Excluir meu perfil" (red outline and label) |
| `src/pages/MyProfile.js:879` | "Confirmar exclusão" (red filled) |
| `src/pages/MyProfile.js:888` | Delete confirmation border |

The no-profile banner keeps its white background, `#DDD` border and `#333` text. The header buttons "Meu perfil" and "Sair" stay white.

Notes:
- `#E5E6F0` (web page) and `#F0F0F5` (mobile sign-in) are cool greys and stay.
- Pressed and disabled keep today's mechanism (opacity or the React Native default). No new shades.
- There are no selected states and no visible focus outlines today, so none are recoloured.

## 7. Tokens

| Token | Value | Use |
|---|---|---|
| primary | `#106902` | header, status bar, filled buttons, brand icon, spinners |
| primary hover | `#0C5201` | web hover of filled buttons |
| secondary | `#023c69` | links, text buttons, outlined buttons |
| secondary hover | `#012A4A` | web hover of links and text buttons |
| primary tint | `#E7F0E7` | tech chip background |

Each app defines only the tokens it uses. The hover tokens are web only; the tint is mobile only.

## 8. Contrast (WCAG 2.x)

| Foreground | Background | Used for | Ratio | AA |
|---|---|---|---|---|
| `#FFF` | `#106902` | filled buttons, header, status bar | 6.90 | pass |
| `#FFF` | `#0C5201` | hovered filled button | 9.45 | pass |
| `#FFF` | `#023c69` | not used today | 11.33 | pass |
| `#106902` | `#FFF` | filled button edge on cards and banner, icon, spinner | 6.90 | pass |
| `#106902` | `#E5E6F0` | web page background | 5.56 | pass |
| `#106902` | `#F0F0F5` | sign-in icon, spinner, button edge | 6.07 | pass |
| `#106902` | `#F2F2F2` | list and profile buttons, spinner | 6.16 | pass |
| `#023c69` | `#FFF` | links, "Sair" (web), banner and confirmation outlined buttons | 11.33 | pass |
| `#023c69` | `#E5E6F0` | link on page background | 9.13 | pass |
| `#023c69` | `#F0F0F5` | mobile text button | 9.98 | pass |
| `#023c69` | `#F2F2F2` | outlined button border and text | 10.12 | pass |
| `#012A4A` | `#FFF` | hovered link | 14.67 | pass |
| `#012A4A` | `#E5E6F0` | hovered link on page | 11.81 | pass |
| `#333` | `#E7F0E7` | chip text | 10.84 | pass |
| `#023c69` | `#E7F0E7` | chip "×" | 9.72 | pass |

Disabled and busy states. WCAG exempts inactive controls; the numbers are for information.

| State | Ratio |
|---|---|
| Web submit at 0.6 opacity on white, white text | 2.89 |
| Outlined button at 0.6 opacity on `#F2F2F2` | 3.49 |
| Sign-in busy at 0.7 opacity, white spinner (the opacity dims the spinner too, both over `#F0F0F5`; QA-PAL-5) | 3.64 |

White on today's `#7D40E7` is 5.59 and on `#8E4DFF` is 4.51, so every filled button gets more readable. Green against blue is only 1.64:1, so colour alone must never tell two things apart. Shape (filled, outlined, text) and labels do that today.

## 9. Acceptance criteria

Web

- **AC-1.** Given I am signed in, when the profile form shows, then "Salvar" or "Atualizar" has a `#106902` background with white text.
- **AC-2.** Given that button is enabled, when a pointer hovers over it, then its background is `#0C5201`.
- **AC-3.** Given the dev list, when a dev with a GitHub profile shows, then its link is `#023c69`, and `#012A4A` on hover; and "Perfil do GitHub indisponível" stays grey.
- **AC-4.** Given I am on the signed-in header or the unavailable screen, when "Sair" shows, then it is `#023c69`; and the header one is `#012A4A` on hover.
- **AC-5.** Given the app is open in a mobile browser or installed, when the browser applies the theme colour, then it is `#106902`; and the GitHub sign-in button is still `#24292e` (hover `#000`).
- **AC-19.** *(2026-12-25 decision.)* Given the unavailable screen, when "Tentar novamente" shows, then it has a `#106902` background with white text, `#0C5201` on hover, with the same shape, text and position as before; and "Entrar com GitHub" on the sign-in screen is still `#24292e` (hover `#000`).

Mobile (iOS and Android)

- **AC-6.** Given any screen with a header, when it shows, then the header is `#106902` with white title, back control and header buttons.
- **AC-7.** Given either platform, when the app shows, then the status bar content is light and readable over the header, with no purple band and no white or grey strip that was not there before.
- **AC-8.** Given the sign-in or unavailable screen, when it shows, then the icon and filled buttons are `#106902`, and the text button "Sair" is `#023c69`.
- **AC-9.** Given the map screen in any state (session loading, locating, location error, map, list), when it shows, then spinners and filled buttons (search, retry, settings, list toggle, "Ver perfil") are `#106902`, and the outlined retry button is `#023c69`.
- **AC-10.** Given "Meu perfil" in create or edit mode, when it shows, then spinners and filled buttons (including "Adicionar") are `#106902`, outlined buttons and the chip "×" are `#023c69`, and chips have a `#E7F0E7` background.
- **AC-11.** Given "Meu perfil" in edit mode, when "Excluir meu perfil" and its confirmation show, then the delete button, "Confirmar exclusão" and the confirmation border are still `#C0392B`, and "Cancelar" is `#023c69`.
- **AC-12.** Given I have no profile, when the map shows the no-profile banner, then "Criar perfil" is `#106902` with white text and "Agora não" has a `#023c69` border and label.

Accessibility and quality

- **AC-13.** Given any pair in the first table of section 8, when it is measured, then it meets its target.
- **AC-14.** Given a banned value, in any spelling NFR-P3 lists, anywhere in the paths of NFR-P3, when the unit tests run on a PR, then they fail and name the file and the value.
- **AC-15.** Given the finished change, when the unit tests run, then both guards pass.
- **AC-16.** Given the finished change, when one searches an app's production source for the values of section 7, then each appears only in that app's theme source (the web `theme-color` and `theme_color` literals excepted), so changing a token there changes every use. The search covers the spellings NFR-P3 lists and the paths it names; native files are outside them (the Android `colorPrimary` template default of section 5 is not a use).
- **AC-17.** Given the change, when the web unit, mobile unit, Playwright, Detox and Maestro suites run, then they pass with no change to steps, testIDs or texts, and the diff changes no grey, red or layout property.
- **AC-18.** Given the PR, when it is opened, then it carries before and after screenshots: web sign-in, signed-in form (normal and hover) and dev list; mobile sign-in, map, list, location error, no-profile banner, "Meu perfil" and delete confirmation, on both iOS and Android.

## 10. QA plan, risks and notes

### 10.1 QA plan

| What | How |
|---|---|
| Purple gone (AC-14, AC-15) | The two unit tests; prove each fails with one purple planted |
| Static review (AC-16, AC-17) | The diff touches colour values, their references, the theme sources and the guard tests only |
| Web (AC-1 to AC-5, AC-19) | Vitest, lint, build, Playwright; manual pass in a browser with hover |
| Mobile (AC-6 to AC-12) | Jest; Maestro and Detox on the iOS simulator and Android emulator; manual pass for colours |
| Human eye | Status bar and header on both platforms, buttons over map tiles (green parks), banner buttons, green "Atualizar" near red "Excluir meu perfil", success text near green buttons |

The existing suites match by text and testID and assert none of the old colour values. Screenshots are attached to the PR, not committed.

### 10.2 Risks

- Green buttons over green areas of the map are less distinct than purple was. Check in screenshots; the shadow stays.
- Red and green look alike with red-green colour blindness. Destructive actions are told apart by label and confirmation, which must stay.
- Success messages are green, close to the brand colour. They stay text only, so they should not read as buttons.
- The guards catch the listed values in the spellings NFR-P3 lists, not a new purple shade. Review covers that, and the spellings they do not catch: a value split across strings or built at run time (`'#' + '8E4DFF'`), `hsl()`, percentages in `rgb()`, numeric separators (`0x8E_4D_FF_FF`), decimal values with an alpha other than opaque, the decimal of `0xRRGGBB` (no colour on React Native, and it matched ordinary numbers), any decimal on web, CSS named colours, and a text file in an encoding other than UTF-8 or UTF-16 that still decodes as UTF-8. On mobile a second module of colour constants, or tokens destructured once (`const { primary } = colors`), is not checked by name either.
- Android edge-to-edge may ignore the status bar background colour. The header must look right either way.

### 10.3 Notes for DEV

- Delivery: one PR for both apps, branched from current `main`.
- Change colours only. Leave unrelated things as they are (for example the `backgroud` typo in the `Sidebar.css` transition).
- The web guard lives under `dev/web/src`, which it scans, so it must not fail on its own list of values.
- Line numbers in section 6 are a guide; grep again before editing.
- No new dependency and no native change. Do not run `expo prebuild`.
- Add the requirement entries to `qa/docs/01-requirements.md` in the same PR.

## 11. User decisions (2026-12-24)

| Question | Options offered | Answer |
|---|---|---|
| Q1. Which elements are green and which blue? | A (recommended): filled buttons, header, icon and spinners green; links, text and outlined buttons blue. B: all buttons and links green, header blue. C: as A, but outlined and text buttons green too | **A** |
| Q2. Hover shades (web)? | A (recommended): derived `#0C5201` and `#012A4A`. B: the user supplies them | **A** |
| Q3. Shared colour source? | A (recommended): a theme module on mobile and CSS variables on web. B: replace the hex values in place | **A** |

Defaults set by this spec and not objected to: the browser theme colour goes from black to green; the cool-grey backgrounds (`#E5E6F0`, `#F0F0F5`) and the success greens stay; the web GitHub button stays dark, while the mobile "Entrar com GitHub" button turns green.

### User decisions (2026-12-25, after the QA review)

| Question | Answer |
|---|---|
| Q4. The guards caught only hex spellings; the same purples as `rgb(...)` or as numbers passed (QA-PAL-3). Should they catch those too? | **Yes**: rgb()/rgba() and numeric spellings, in CSS and JS (NFR-P3) |
| Q5. On the web unavailable screen "Tentar novamente" is GitHub's dark (it was never purple), while the same button turns green on mobile. Should the web one turn green? | **Yes**, primary with primary hover, through its own class; "Entrar com GitHub" stays dark (section 6.1, FR-P1, AC-19) |
| Q6. Should `CLAUDE.md` get one line saying where the colours live? | **Yes, one line** under "Client responsibilities" |

Also fixed in that round: §8's busy sign-in ratio (QA-PAL-5) and the note on Android's `colorPrimary` (section 5, QA-PAL-4). In the second QA round the numeric spellings follow React Native's `0xRRGGBBAA` (QA-PAL-6) and decimals no longer match inside fractions or longer numbers, with none on web (QA-PAL-7); both are in NFR-P3.
