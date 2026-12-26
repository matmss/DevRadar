# Spec 12: Nearby devs list on the mobile map screen (BUG-017)

Status: delivered (PR #127, `77559d3`, 2026-12-23). Decided 2026-12-19. Goal approved 2026-12-19; the user's answers to the questions are in section 7, DEV's own choices in section 9.

## 1. Problem and value
On Android, Google Maps draws markers and callouts itself, so `marker-<_id>` and `callout-<_id>` are not views (BUG-017). Detox and Maestro cannot find them, so the 4 `@markers` scenarios in `qa/mobile-tests/e2e/map-search.feature` are skipped on Android. Maestro flows 02 and 07 check markers on iOS only. TalkBack users cannot reach markers or callouts either. On iOS, markers are found only through the avatar testID `avatar-<_id>` (BUG-018).

Value:
- Android and TalkBack users can see and open the devs the map shows.
- QA gets stable views to test on both platforms.

## 2. User stories
- US-1. As a TalkBack or VoiceOver user, I want a list of the nearby devs with readable labels, so that I can find a dev and open their GitHub profile without touching map markers.
- US-2. As any user, I want the list to show the same devs as the map, updating live, so that the two never disagree.
- US-3. As a tester, I want stable testIDs on the list and its rows, so that Detox and Maestro verify search results and live pushes on Android as well as iOS.

## 3. Scope
In scope: `dev/mobile/src/pages/Main.js` (or a small new component beside it), UI text in Brazilian Portuguese, mobile unit tests in `dev/tests/mobile/`, and the QA changes in section 6.

Out of scope:
- Backend, web and API changes. The data is the existing `/search` payload plus the socket pushes.
- New search filters, pagination, or a distance or radius control.
- Fixing BUG-016 (Maps key) or BUG-019.
- Bumping `react-native-maps` (see Q4).
- A native profile screen. The existing `Profile` WebView is reused.
- Removing or changing markers, callouts, or the iOS avatar testIDs.
- Offline caching of the list.

## 4. Data and behaviour rules
- R1. The list renders exactly the `devs` state of `Main.js`. This is the state the map renders, so it is not filtered, deduplicated or fetched separately. It holds the `/search` result and the live `new-dev`, `dev-updated` and `dev-deleted` merges from `services/devList.js`. Everything below is presentation only.
- R2. Each row shows:
  - the dev's name, or "Dev sem nome" when the name is empty or missing;
  - the techs joined by ", ", as the callout does;
  - the bio, if present (the callout shows it);
  - a way to open the profile.
- R3. Profile rule, same as the callout. If `githubLoginOf(dev)` returns a login, the row has an action that calls `navigation.navigate('Profile', { github_username: login })`. If it returns null (stale or invalid login), there is no action. The row shows "Perfil do GitHub indisponível" instead, and the Profile screen is never opened.
- R4. The list is shown only when the map is shown (a position exists). The location states (locating, denied, blocked, unavailable) keep their screens unchanged.
- R5. Existing behaviour is unchanged:
  - map and region handling;
  - the search field and button;
  - search error handling;
  - the socket connect/disconnect rules;
  - location states and announcements;
  - 401 handling.
- R6. Accessibility:
  - Every interactive element has `accessibilityRole` and `accessibilityLabel`.
  - The profile action has role `button` (or `link`) and a label such as "Ver perfil de <nome> no GitHub" (it contains the visible text, WCAG 2.5.3 Label in Name; QA-N17-2).
  - Each row is one accessible unit, with a label that reads the name, techs and profile state in order.
  - Touch targets are at least 44x44 pt.
  - The list toggle announces its state ("Ver lista" or "Ver mapa") and changes its label when pressed.
  - Live changes do not steal focus.
  - When the result count changes after a search, a polite announcement is made (for example "3 devs encontrados").
- R7. Stable testIDs:

| Element | testID |
|---|---|
| Toggle button (Q1) | `nearby-list-toggle` |
| List container | `nearby-list` |
| Row | `nearby-item-<_id>` |
| Row name | `nearby-item-name-<_id>` |
| Row techs | `nearby-item-techs-<_id>` |
| Profile action | `nearby-item-profile-<_id>` |
| "Perfil indisponível" text | `nearby-item-no-profile-<_id>` |
| Empty state | `nearby-list-empty` |

  Existing testIDs (`map-view`, `search-input`, `search-button`, `search-error`, `marker-*`, `avatar-*`, `callout-*`) stay as they are.
- R8. Performance: a `FlatList` (virtualised) keyed by `_id`. 200 devs must not make the screen unresponsive.
- R9. No new network calls, dependencies or native changes. If a dependency turns out to be necessary, DEV stops and asks.

## 5. Acceptance criteria

- AC-1. Same devs as the map. Given a search that returned devs A and B, when the list is open, then it shows exactly A and B and no others, in the order of Q2.
- AC-2. Row content. Given a dev with name "Ana", techs ["ReactJS", "Go"] and a valid login, then the row shows "Ana", "ReactJS, Go" and the profile action. Given a dev with no name, then the row shows "Dev sem nome".
- AC-3. Open profile. Given a row with a valid login, when I tap its profile action, then the app navigates to `Profile` with `{ github_username: <login> }`.
- AC-4. Stale or invalid login. Given a dev whose login is stale (for example `_stale_<id>`) or invalid, then its row shows "Perfil do GitHub indisponível", has no profile action, and tapping the row does not navigate.
- AC-5. Live new dev. Given the map is subscribed from a search, when a `new-dev` push arrives for a dev in range, then a new row appears without a new search, and the marker appears as before.
- AC-6. Live update. Given a dev on the list, when `dev-updated` arrives (new name or techs), then that row changes in place and is not duplicated. A dev not yet listed is added, as `upsertDev` does.
- AC-7. Live delete. Given a dev on the list, when `dev-deleted` arrives, then its row disappears, and the marker too.
- AC-8. New search replaces. Given the list shows A and B, when I search again and the result is C, then the list shows only C. A failed search (`search-error`) leaves the list as it was, as the map does.
- AC-9. Empty state. Given a search with no results (or before any search), then the list shows the empty-state text from Q3, exposed as `nearby-list-empty`, and is never blank.
- AC-10. Location states unchanged. Given location is locating, denied, blocked or unavailable, then no list or toggle is shown, and those screens behave exactly as today.
- AC-11. Map unchanged. Given the list feature, then the map still renders markers and callouts, the region change still works, and the search field and button behave as before (the existing Main unit tests pass unmodified, except for the wrapper changes needed for Q1).
- AC-12. Accessibility. Given TalkBack or VoiceOver, then:
  - each row reads as one element: name, techs, and profile state;
  - the profile action is announced as a button or link with its label;
  - the toggle announces the current view;
  - an announcement tells the result count after a search;
  - nothing needs a map gesture.
- AC-13. Session safety. Given a sign-out or a 401 while the list is open, then the screen is replaced by the sign-in screen, the socket is closed, and no late push renders after unmount.
- AC-14. Malformed push. Given a push `isRenderableDev` rejects, then the list is unchanged and nothing crashes.
- AC-15. Scale. Given 200 devs, then the list scrolls without a visible freeze (DEV reports the check).
- AC-16. No other layers changed. The PR touches no backend or web file, adds no dependency, and `config.test.js` and the existing mobile unit tests pass.

## 6. Tests

### 6.1 Unit (Jest, `dev/tests/mobile/`)
Cover AC-1 to AC-9, AC-12 (roles and labels), AC-13 and AC-14 with a mocked `react-native-maps`, socket and API. The unit tests are the only place the list can be checked on this Mac, so keep them thorough.

### 6.2 `qa/mobile-tests/e2e/map-search.feature` (Detox + jest-cucumber)
The 4 `@markers` scenarios change as follows:
- Keep all 4 `@markers` scenarios as they are, iOS only. The comment and the Android tag filter stay.
- Add 4 list scenarios, tagged `@nearby-list` (not `@markers`), that run on Android and iOS:
  1. `@smoke @P1` Searching by tech shows matching nearby developers in the list. The matching dev's row `nearby-item-<_id>` is visible, and a non-matching dev's row is not.
  2. `@P2` A list row shows the developer's name and techs.
  3. `@P2` Tapping a row's profile action opens the Profile screen (navigation and WebView, like the callout scenario).
  4. `@integration @P1` A live "new-dev" event adds a row without re-searching.
- Add two scenarios, one for the empty state (AC-9) and one for a stale-login row with no link (AC-4). These need a seeded stale dev, which `scripts/backend.js` or `auth-fixtures` may have to support. QA decides whether the seed is feasible.
- Each scenario first taps `nearby-list-toggle` (Q1).

### 6.3 Maestro
- `02-search-by-tech.yaml`: keep the iOS-only avatar check. Add a platform-neutral block (no `when`) that asserts `nearby-item-.*` is visible after the search. The seeded Go dev must not appear in the list (`assertNotVisible` on its row).
- `07-live-new-dev.yaml`: keep the iOS-only avatar check on `avatar-${output.registeredDevId}`. Add a platform-neutral `extendedWaitUntil` on `nearby-item-${output.registeredDevId}`. The Android branch then verifies the live push instead of only checking that nothing breaks.
- Update the comments that say "iOS only" so they point to BUG-017 and the list.
- A new flow `08-nearby-list-profile.yaml`: search, tap `nearby-item-profile-<id>`, assert the Profile screen. Optional, at QA's discretion.

### 6.4 Bug tracker and docs
After DEV and QA finish, QA updates BUG-017 to "mitigated: covered through the list; marker visibility itself still unverifiable on Android". Update CLAUDE.md's BUG-017 sentence and the `@markers` note. The bug stays open as a Google Maps limitation unless the user closes it.

### 6.5 Cannot be verified on this Mac
- Android emulator runs (Detox, Maestro, TalkBack): it needs free memory this 8 GB Mac does not have alongside Metro and Xcode. Mark the Android E2E as pending and run it later on a bigger machine or CI. The unit tests carry the evidence meanwhile.
- A real TalkBack pass needs an Android device or emulator.
- A real VoiceOver pass can be done on the iOS simulator's Accessibility Inspector, but not a real spoken pass.
- BUG-016 (Maps key) can still block markers on Android, but the list does not depend on it.

## 7. User decisions (2026-12-19)

- Q1. How is the list shown? **A toggle button "Ver lista" / "Ver mapa"** (testID `nearby-list-toggle`) that swaps the map for a full-screen list and back. The search field and button stay usable in both views. Returning to the map must keep its region and must not trigger a new search or socket reconnect (R5, section 8); if unmounting `MapView` would do that, hide it instead, and say which was chosen and why (section 9, D1).
- Q2. Sort order? **Nearest first**, by distance from the last search's centre (the current region before any search), ties by name; live pushes land in their sorted position. A small mobile distance helper, no new dependency; no distance text.
- Q3. Empty-state text? **"Nenhum dev encontrado por aqui. Tente outras techs ou outra região."** (testID `nearby-list-empty`), also before the first search.
- Q4. (a) Tapping a row? **Only the per-row profile button opens the profile** (`nearby-item-profile-<_id>`); tapping elsewhere on the row does nothing; no map centring. (b) Bump `react-native-maps`? **No.**

## 8. Risks and notes for DEV
- If the toggle swaps the map out, check that remounting the `MapView` does not reset the region or trigger a new search or socket connect. R5 forbids any change of behaviour there.
- `searchForm` is positioned absolutely over the map. It must remain usable in the list view, or the user cannot search from there.
- The callout and list share the same rules (name fallback, login rule). A small shared helper is welcome, but must not change the callout output.
- Iterating `devs` with `FlatList` needs `keyExtractor` on `_id`. `upsertDev` guarantees unique entries by identity.

Relevant files:
- `dev/mobile/src/pages/Main.js`
- `dev/mobile/src/services/devList.js`
- `qa/mobile-tests/e2e/map-search.feature`
- `qa/mobile-tests/maestro/02-search-by-tech.yaml`
- `qa/mobile-tests/maestro/07-live-new-dev.yaml`
- `dev/docs/11-reinstall-sign-out-spec.md`

## 9. DEV decisions

- D1. **The map is hidden, not unmounted.** The `MapView` stays mounted under the list: an opaque backdrop covers it (and takes its touches) with the list below the search form and the toggle, and while the list is shown the map's wrapper is hidden from screen readers (`importantForAccessibility="no-hide-descendants"`, `accessibilityElementsHidden`). Unmounting would not by itself search or reconnect (both only run from the search button), but re-creating the native map reloads its tiles and every marker, and the new map's first `onRegionChangeComplete` can report the region as it fits it to its view, so the region could drift and `currentRegion` (the next search's centre) with it. Kept mounted, the camera, the region state and the markers are untouched. The list itself mounts only while shown (its scroll position is not kept between toggles).
- D2. The toggle is a pill at the top right, just below the search form (`top: 80`), above both views. Not at the bottom: on iOS the keyboard stays open after a search (nothing dismisses it, Maestro cannot either) and would cover it. In the list view the search field and button work as on the map, and a search keeps the list view; `keyboardShouldPersistTaps="handled"` lets the profile button work with the keyboard open. The list starts below the toggle (`top: 136`) and never overlaps the search form or the toggle, and it comes after them in the view tree, so screen readers reach the search, then the toggle, then the rows (native views can be ordered by zIndex, so a list drawn under them would come first).
- D3. Search centre: the latitude/longitude the last *successful* search was sent with (a failed search changes neither the devs nor the centre); before any search, the centre of the current region (the list is always empty then: live pushes only come after a search). Distance: haversine on MongoDB's 2dsphere radius, 6378.1 km, as the backend's `calculateDistance` (`dev/mobile/src/services/nearbyList.js`). Ties by the shown name (`localeCompare` `pt-BR`, base sensitivity), then by `_id`, so the order is stable. A dev without finite coordinates (never from `/search` or a push `isRenderableDev` accepts) sorts last.
- D4. The callout is not touched. The list uses its own helpers with the callout's exact rules (`dev.name || 'Dev sem nome'`, techs joined by ", ", `githubLoginOf`). The bio row is shown only for a non-empty bio (the callout renders an empty one).
- D5. A row is two accessibility stops: the row's content as one element (label "<name>. Techs: <techs>. <bio>. <profile state>", "Nenhuma tech informada" for an empty list, the bio only when present, profile state "Perfil do GitHub disponível" or "Perfil do GitHub indisponível"), then the profile button (role `button`, label "Ver perfil de <name> no GitHub" (QA-N17-2: it starts with the visible text), visible text "Ver perfil", at least 44x44). The row container itself is not touchable.
- D6. Announcements, all polite (`announceForAccessibilityWithOptions` with `queue: true`: queued after current speech on iOS; Android has one kind): after every failed search, its error text (QA-N17-3: `accessibilityRole="alert"` alone is not spoken; a 401 shows and says nothing, the session ends); after every successful search, the result count ("Nenhum dev encontrado", "1 dev encontrado", "N devs encontrados"), in either view, also when the count did not change (the user asked); on a toggle press the view now shown ("Mostrando a lista de devs" / "Mostrando o mapa"), since the focused button's new label is not read again by itself. Live pushes announce nothing and never move focus.
- D7. Files: the list is `dev/mobile/src/components/NearbyList.js` (a component, not a screen, so not in `pages/`), its texts and rules `dev/mobile/src/services/nearbyList.js`. One extra testID, `nearby-item-bio-<_id>`, on the bio. `nearby-item-<_id>` is the row's outer view (a plain view, like `location-error`, which both E2E tools find).
- D8. The search button (an icon only) gets `accessibilityRole="button"` and `accessibilityLabel="Buscar devs"`: a screen-reader user of the list view has to reach it. Its testID and behaviour are unchanged.
- D9. `search-error` moves down to `top: 136` on the map (below the toggle; same text, testID and role). *Note (spec 16, `dev/docs/16-map-screen-usability-spec.md` R11, 2026-12-25): the fixed `top: 80` (D2) and `top: 136` offsets are replaced by one column over the map (search form, toggle, map-view error, then the list, at least 8 pt below), so nothing overlaps at large text; the order for screen readers and the list view's error outside the scrolling rows are unchanged. Since R17 the search button and the keyboard's search key also close the keyboard (D2's "nothing dismisses it" no longer holds).* In the list view it sits above the rows, fixed in the list's container outside the scrolling `FlatList` (QA-N17-4: as a `ListHeaderComponent` it scrolled away, so after scrolling down a failed re-search showed nothing).
- D10. Stale-login E2E seed: a legacy dev (no `github_id`) stored with the placeholder login `_stale_...` through the existing `/__test__/seed-dev` route; the harness route cannot set `github_username_stale`, and the app treats the placeholder as no GitHub login either way (`githubLoginOf`).
- D11. QA review fixes (2026-12-19, QA's tests `qa/mobile-tests/unit/nearbyListReview.test.js`):
  - QA-N17-1 (Medium): the View around the `MapView` had only its default props in the map view, so Fabric flattened it and every toggle moved the native map between two native parents; react-native-maps 1.27.2 on Android treats that as a detach and re-attach (state saved, markers cleared and re-added, `onMapReady` again, possibly a region change), which D1 exists to avoid. The wrapper now has `collapsable={false}`, so it is a native view in both states. Nothing else between the map and the screen's root changes props with the toggle.
  - QA-N17-2 (Low): the profile button's label is "Ver perfil de <name> no GitHub" (D5).
  - QA-N17-3 (Low): a failed search announces its error politely (D6).
  - QA-N17-4 (Low): the list view's search error no longer scrolls with the rows (D9).
