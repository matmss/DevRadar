# Spec 16: Map screen usability: large text, keyboard and empty search

Status: delivered (PR #139, `6013dc4`, 2026-12-26). Final 2026-12-25; revised 2026-12-26 after the device runs (Android R10/AC-8 user decision, QA-MS-5 to QA-MS-7). The user chose the recommended default for every question in section 7 (Q1 to Q5). One delivery (one PR).

## 1. Problem and value
Device checks on 2026-12-25 (Android Pixel 6a API 34 emulator, iPhone 17 iOS 26.3 simulator, `main` at `ad6ba06`) found three problems on the map screen.

- **Large text.** At iOS `accessibility-extra-extra-extra-large` (AX5):
  - The no-profile banner takes about 60% of the screen. The map and list are a thin strip where no row fits.
  - The header overflows: "Meu perfil" and "Sair" are clipped and "DevRadar" disappears.
  - The search error is cut to one line.
  - On Android at font scale 2.0 the title reads "D…" and the username "e2e-mo…".
- **Keyboard.** It is never dismissed after a search. On iOS it covers half of the results.
- **Empty search.** An empty field still sends `GET /search`. The 400 shows "Não foi possível buscar devs, tente novamente", which reads like a network failure.

Value:
- Large-text users can use the search, the results and the header actions.
- Every user sees the results right after searching.
- A user who forgot to type a tech is told what to do.

## 2. User stories
- US-1 (P1). As a large-text user, I want the map and list to keep usable space when the banner is shown, so that I can read the results.
- US-2 (P1). As a large-text user, I want "Meu perfil" and "Sair" whole and reachable, so that I can manage my profile and session.
- US-3 (P1). As a large-text user, I want the search field, toggle, error and rows to wrap and not overlap, so that nothing is cut off.
- US-4 (P1). As a phone user, I want the keyboard to close when I search, so that I can see the results.
- US-5 (P2). As a user who searches with an empty field, I want to be told to type a tech, so that I do not think the app or network is broken.

## 3. Scope
In scope:
- `dev/mobile/src/pages/Main.js`, `components/ProfileBanner.js`, `components/NearbyList.js`.
- The map header in `routes.js`.
- One line of text in `pages/MyProfile.js` (R9).
- UI text in pt-BR, unit tests in `dev/tests/mobile/`, and the QA changes in section 6.

Out of scope:
- Backend, API and web changes.
- New dependencies or native changes (no `prebuild`, no edits under `android/` or `ios/`).
- Large-text layout of the location state screens (locating, denied, blocked, unavailable), sign-in, "Meu perfil" (beyond R9), the GitHub `Profile` screen and the map callouts.
- A redesign of the header or the banner, dark mode, landscape or tablet layouts.
- Search suggestions, search history, a clear button, or cancelling a search in flight.
- BUG-016 and BUG-017.

## 4. Data and behaviour rules

### Text scaling
- R1. Font scaling stays on everywhere. `allowFontScaling={false}` is not used, and no app-wide default is set.
- R2. Content has no cap: the list rows (name, techs, bio, "Perfil do GitHub indisponível", "Ver perfil") and the list's empty state.
- R3. Only these elements have a `maxFontSizeMultiplier`:

| Element | Cap | Justification |
|---|---|---|
| Search field (text and placeholder) | 2.0 | Meets the 200% of WCAG 1.4.4. Larger text hides what was typed in a one-line field |
| "Ver lista" / "Ver mapa" | 2.0 | Meets 200%. A floating control that covers the map and list |
| Search error (map and list views) | 2.0 | Meets 200%. It is fixed above the results and would push them off screen |
| Banner text and both buttons | 2.0 | Meets 200%. A secondary prompt that must not displace the main content |
| Header title, "Meu perfil", "Sair", username | 1.5 | A native navigation bar has a fixed height (Q1). This is below WCAG's 200% |

### Banner
- R4. The banner is never taller than 40% of the height of the map screen (below the header), bottom safe area included.
- R5. If its content does not fit in that height, the banner scrolls inside itself. "Criar perfil" and "Agora não" stay reachable. The text is never truncated with an ellipsis.
- R6. It stays below the map and list, never over them, as in spec 14 AC-2. Its texts, actions and testIDs do not change.

### Header
- R7. "Meu perfil" and "Sair" are never clipped, truncated or pushed off screen, and keep a touch target of at least 44x44 pt. They are the first priority for header width.
- R8. The title "DevRadar" is shown whole on screens at least 375 pt or dp wide. On narrower screens it may truncate. It never takes width from the two actions. *Note (DEV, 2026-12-25): the title and the right side are separate native views, so the username's maximum width is computed from the window width and font scale (`services/textScale.js` `headerUsernameMaxWidth`, estimates of the texts' widths): 100 at 375 wide and scale 1, 41 at 375 and 1.3, 77 at 411 and 1.3, at most 120; with no room for a letter (under 24) the username is not shown. To be confirmed on a device.*
- R9. When the system font scale is above 1.3, the username is not shown in the header. "Meu perfil" shows "Conectado como <login>" (testID `profile-signed-in-as`, full scaling, wraps) at every text size. At 1.3 or below the header shows the username as today, under `signed-in-username`, and it may truncate. *Note (DEV, 2026-12-25, QA-MS-4 re-check): also at 1.3 or below, the username is not shown when the header has less than 24 of room for it (R8's note): screens narrower than about 358 wide at 1.3, 329 at 1.15 and 299 at 1.0 (estimates, to be confirmed on a device). "Meu perfil" still shows "Conectado como <login>".*
- R10. On iOS, a text size change made while the app is open takes effect on returning to it, without a relaunch. On Android, a font size change while the app is open re-creates the screen: it is drawn correctly at the new size, and the search, its results, the list view and the typed techs are lost, as after a relaunch (user decision 2026-12-26, section 7). *Note (DEV, 2026-12-26, QA-MS-6): on iOS a live change re-measured uncapped text, but text with `maxFontSizeMultiplier` and the header's custom views kept their old boxes with the bigger font ("Dev", "Meu pe…", "Sai", the toggle and the banner clipped) until they mounted again. So the capped, stateless pieces are keyed by the font scale (`services/textScale.js` `textScaleKey`, with a name per piece so that siblings never share a key, QA-MS-7) and mount fresh when it changes: the header title and the whole right side (username, "Meu perfil", "Sair"), the list toggle, both search error texts and the banner. Never the map (QA-N17-1), the search field (it would lose focus and the typed text; not seen clipped), the list or the screen's state. To be confirmed on the iOS simulator.*

### Search area and list
- R11. The list starts below the real bottom of the search field, the toggle and the error (when shown), with a gap of at least 8 pt. No fixed `top: 136`. The same applies to the error on the map view. No two of these overlap at any text size.
- R12. The search field and button grow in height with the text (50 pt minimum).
- R13. The search error wraps onto as many lines as it needs. It is never cut to one line.
- R14. When the font scale is 1.5 or more, a list row puts "Ver perfil" below the details, so the details keep the row's full width. Names, techs and bio wrap. The bio keeps its 3-line limit below 1.5 and is shown whole from 1.5.
- R15. The screen-reader order stays: search field, search button, toggle, search error, rows, banner. The row labels of spec 12 D5 do not change.

### Keyboard
- R16. The search field's keyboard shows a search return key (`returnKeyType="search"`).
- R17. Tapping `search-button` and pressing the return key do the same thing: run the search (or R19) and dismiss the keyboard. The keyboard closes at once, without waiting for the answer, and also when the search fails.
- R18. A silent refresh after a profile change (spec 14 AC-28) does not touch the keyboard. With the keyboard open, one tap on a row's "Ver perfil" still opens the profile.

### Empty search
- R19. Before any request, the field is split on commas, each part trimmed and empty parts dropped (the rule of the backend's `parseStringAsArray`; `splitTechs` in `services/techChips.js` already matches it). If nothing is left:
  - no `GET /search` is sent;
  - `search-error` shows "Digite pelo menos uma tech para buscar. Ex.: ReactJS";
  - the message is announced politely, once per attempt;
  - results, search centre, the remembered last search and the live subscription stay as they are.
- R20. The message clears when a valid search starts. Typing alone does not clear it.
- R21. A valid search sends `techs` as it does today. Real failures keep their messages: "Não foi possível buscar devs, tente novamente" and "Perfil ocupado, tente novamente.".
- R22. The search button stays enabled with an empty field (Q3).

## 5. Acceptance criteria

"Largest text" means iOS AX5 on iPhone 17 and Android font scale 2.0 on Pixel 6a.

### US-1: Banner
- AC-1. Given largest text and no profile, when the map is shown, then the banner is at most 40% of the screen below the header.
- AC-2. Given largest text and the banner, when I read and use it, then its whole text can be read, and "Criar perfil" and "Agora não" can each be reached and tapped, scrolling inside the banner if needed.
- AC-3. Given largest text, the banner, no search error and at least one result, when I open the list, then the list's visible area is at least 200 pt or dp tall, and I can scroll to every part of every row.
- AC-4. Given default text, when the banner is shown, then it looks and behaves as before and does not scroll.

### US-2: Header
- AC-5. Given largest text, when the map screen is shown, then "DevRadar", "Meu perfil" and "Sair" are whole, not overlapping, and each action responds to a tap.
- AC-6. Given a font scale above 1.3, when the header is shown, then it has no username. When I open "Meu perfil", then "Conectado como <login>" shows the whole login.
- AC-7. Given a font scale of 1.3 or less, when the header is shown, then `signed-in-username` shows the login as today.
- AC-8. (iOS) Given the app is open, when I change the system text size and return, then the header, banner, search area and list follow the new size without a relaunch. (Android, R10) The screen is re-created at the new size, drawn correctly, without the earlier search.

### US-3: Search area and list
- AC-9. Given any text size from the smallest to the largest, when the map or list view is shown, then the search field, search button, toggle, error and rows do not overlap.
- AC-10. Given largest text and a failed search, when the error is shown in either view, then its whole text is readable.
- AC-11. Given a font scale of 1.5 or more, when a row is shown, then "Ver perfil" is below the details, is whole, and opens the profile.
- AC-12. Given a screen reader at any text size, when I move through the screen, then the order and labels are those of R15.

### US-4: Keyboard
- AC-13. Given I typed "ReactJS" and the keyboard is open, when I tap the search button, then the keyboard closes and one search runs.
- AC-14. Given the same, when I press the keyboard's search key, then the keyboard closes and one search runs, with the same request and results as the button.
- AC-15. Given the search fails, when I use either trigger, then the keyboard closes and the error is visible.
- AC-16. Given the list view with the keyboard open, when I tap a row's "Ver perfil" once, then the `Profile` screen opens.

### US-5: Empty search
- AC-17. Given the field is empty, only spaces, only commas, or a mix such as " , ,  ", when I tap the button or press the search key, then no request is sent, "Digite pelo menos uma tech para buscar. Ex.: ReactJS" is shown in `search-error` and announced, and the keyboard closes.
- AC-18. Given results on the map or list and a live subscription, when I run an empty search, then the markers, rows and subscription do not change and no result count is announced.
- AC-19. Given the empty-search message is shown, when I type a tech and search, then the message disappears and the search runs as usual.
- AC-20. Given the empty-search message is shown, when I switch between map and list, then it is shown in both views.
- AC-21. Given the field is " ReactJS, ", when I search, then the request is sent.
- AC-22. Given a valid search that gets a 500, a network error or `503 profile_busy`, then the messages are those of today. A 401 still ends the session.

### General
- AC-23. The PR adds no dependency or native change, touches no backend or web code, keeps every existing testID and uses only `theme.js` tokens for brand colours. `theme.test.js`, `config.test.js` and the existing flows pass. Existing unit tests change only where they assume the fixed offsets or the old layout.

## 6. QA plan

### 6.1 Unit (Jest, `dev/tests/mobile/`)
- Empty, spaces, commas and mixed input: no API call, the message, the announcement, results and socket untouched, and cleared by the next valid search.
- Both triggers: one request each, `Keyboard.dismiss` called, `returnKeyType` set.
- `maxFontSizeMultiplier` on exactly the elements of R3 and none on the content of R2.
- Username shown or hidden at font scales 1.0, 1.3 and above, and "Conectado como <login>" in "Meu perfil".
- Row layout below and from 1.5.
- The list and error position follows a simulated layout height, and the banner height follows the 40% bound.

Jest computes no layout. AC-1, AC-3, AC-5, AC-9 and AC-10 need a device or simulator check, with screenshots in the PR.

### 6.2 Detox (`qa/mobile-tests/e2e/`, iOS and Android)
In `map-search.feature`:
1. `@P1 @nearby-list` Searching with an empty field shows the tech message, and then a valid search clears it and fills the list. The specific text also shows that the server's 400 path was not taken.
2. `@P2 @nearby-list` The keyboard's search key runs the search.

In a new `large-text.feature` (`@large-text`), the font size is set before launch (`adb shell settings put system font_scale 2.0`; `xcrun simctl ui <device> content_size accessibility-extra-extra-extra-large`) and always restored afterwards, also on failure:

3. `@P1` With no profile, the banner actions are reachable and a list row's profile action can be reached by scrolling and opens `Profile`.
4. `@P1` "Meu perfil" opens from the header and shows the login. "Sair" signs out.

### 6.3 Maestro (`qa/mobile-tests/maestro/`)
- New `11-search-empty-and-keyboard.yaml`: tap `search-button` with an empty field and assert the message. Then type "ReactJS", press the keyboard's enter key, assert a row in the list and tap its `nearby-item-profile-<id>` without `hideKeyboard`.
- Flows `02`, `07`, `08`, `09` and `10` keep working. Their Android `hideKeyboard` before `search-button` may stay.
- Large text stays in Detox, because the font size is a device setting.

### 6.4 Can only be checked by a person
- Spoken VoiceOver and TalkBack: the empty-search message is heard once, the order of R15, and that closing the keyboard does not lose or jump focus.
- Visual judgement at the largest text on both platforms: whole words, no clipped letters, scrolling inside the banner is discoverable.
- The search key on real and third-party keyboards.

Mark Android runs as pending if this 8 GB Mac cannot do them. Do not assume they pass.

### 6.5 Docs
Update `qa/docs/01` to `03` and the mobile client section of `CLAUDE.md`. Add a note to spec 12 (D9's fixed `top: 136` is replaced by R11) and to spec 14 (AC-35: username rule R9 and the header cap).

## 7. Questions and user decisions (2026-12-25: all recommended defaults: Q1 A, Q2 A, Q3 A, Q4 A, Q5 A)

| Question | Options | Recommended default |
|---|---|---|
| Q1. How far may header text grow? | A: cap at 1.5 in the native header. B: at large text, move "Meu perfil" and "Sair" to a wrapping bar under the header, scaling to 2.0 (meets WCAG 1.4.4, costs map space). C: icon-only buttons at large text | **A.** Simplest, keeps the words and the screen space. It is a known gap against WCAG 1.4.4 for these header texts only |
| Q2. Where does the username go at large text? | A: hidden in the header above 1.3, shown in "Meu perfil". B: a line on the map screen. C: keep it truncated in the header | **A.** It is information, not an action, and the header has no room |
| Q3. Empty field: disable the button or show a message? | A: enabled, with a message. B: disabled | **A.** A screen reader says a disabled button is dimmed but not why, the return key would still need a message, and the screen would open with a button that looks broken |
| Q4. Close the keyboard on an empty search too? | A: yes. B: keep it open for typing | **A.** Both triggers behave the same every time, and the message is not covered |
| Q5. Banner height bound | A: 40%. B: 30% with more scrolling | **A.** At a 2.0 cap the banner should fit without scrolling on both test devices |

*User decision 2026-12-26 (QA-MS-1, Android font size change while the app is open): `fontScale` is not added to MainActivity's `android:configChanges`; nothing under `android/` or `ios/` changes. Without it, Android re-creates the activity on the change and the React tree mounts again: the search, results, list view and typed techs are lost, and everything is drawn correctly at the new size. With it (tried on the Pixel 6a emulator, 1.0 to 1.3), the state was kept, but React Native 0.86 does not re-measure the text already on screen after an in-place `fontScale` change: "Meu perfil" drew as "Meu", "Sair" as "Sa", the toggle and the row button as "Ver", and the row bio was clipped until the app restarted. The user chose correct drawing over kept state, so R10 and AC-8 hold on iOS only. QA's `qa/mobile-tests/unit/androidFontScaleReview.test.js` guards that the line stays out.*

## 8. UI text (pt-BR) and testIDs

| Element | Text | testID |
|---|---|---|
| Empty-search message | Digite pelo menos uma tech para buscar. Ex.: ReactJS | `search-error` (existing) |
| Signed-in line in "Meu perfil" | Conectado como <login> | `profile-signed-in-as` (new) |

Unchanged testIDs: `search-input`, `search-button`, `search-error`, `nearby-list`, `nearby-list-toggle`, `nearby-item-*`, `profile-banner*`, `my-profile-button`, `sign-out-button`, `signed-in-username`, `map-view`. A custom header title or a banner scroll container may get new testIDs if tests need them.

## 9. Risks and notes for DEV
- A native header does not always re-measure custom content after a font size change. Check R10 on both platforms. The native title may need to be a custom title component so that its cap applies.
- A container around the search area must not block map touches beside its controls.
- The `View` around `MapView` keeps `collapsable={false}` (spec 12, QA-N17-1). Toggling must still not remount or move the map.
- A scrolling banner must not take touches or screen-reader focus from the map and list above it.
- The 40% bound and the 200 pt list area are targets set from the code. If they cannot both be met on a test device, report the measurements before changing either.
- Small Android screens (under 375 dp) are not in the test devices. Behaviour there is by R7 and R8 and is unverified.
