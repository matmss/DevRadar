---
name: mobile-jest-navigation
description: The real routes.js navigator (NavigationContainer + native-stack) renders under jest-expo with react-test-renderer; what to mock, and how to find pressables and host refs
metadata:
  type: project
---

Learned on spec 14 PR 1 (2026-12-24, `dev/tests/mobile/routes.test.js`):

- `<SessionProvider><Routes /></SessionProvider>` renders and navigates for real in Jest (native-stack works under jest-expo). Push a screen with the header button's onPress and pop it with the route's `navigation.goBack()` (find the node whose `props.route.name` matches). Mock `react-native-webview` (its TurboModule `RNCWebViewModule` is missing in Jest), and also secure store, file-system legacy, web-browser, crypto, location, maps and socket.io-client, as SessionContext tests do.
- `services/socket.js` `connect()` calls `socket.disconnect()` first, so "no disconnect" means comparing counts taken after the search.
- A wrapper component that passes `testID` and `onPress` to a `Pressable` matches twice in `findAll`. Take the last (deepest) match, and skip the call when its `disabled` prop is true, the way the platform does.
- Host refs (e.g. for `AccessibilityInfo.sendAccessibilityEvent` focus) are null in react-test-renderer unless you pass `createNodeMock: (el) => ({ testID: el.props.testID })`. TextInput's mock is a class, so its ref is the instance (`ref.props.testID`).
- Mocked reads that resolve at once batch away intermediate states inside one `act` (a "busy" status is never rendered or announced). Use a deferred promise to see them.
- Since spec 14 PR 2 (2026-12-24) `ProfileProvider` itself sends `GET /devs/me` once per session when `getToken()` returns a token (for the map's banner). Any test that mounts a screen inside it with a token sees one extra `GET /devs/me`: exact request counts must include it, and fake adapters must answer `/devs/me`. With `getToken` returning null it reads nothing.
- A host node's `.parent` in react-test-renderer is often a composite (e.g. the component that rendered it), not the host View above: walk up until `typeof node.type === 'string'` to compare layout parents.

- react-native's Jest preset reports `fontScale: 2` (window and screen, 750x1334). Since spec 16 (2026-12-25) the header hides the username above 1.3 and rows stack from 1.5, so a test about default-size layout must `act(() => Dimensions.set({ window: {...w, fontScale: 1}, screen: {...} }))` and restore the original in afterEach; `useWindowDimensions` follows it live.
- Since spec 16 an empty search field sends no `GET /search` (R19): a test that presses `search-button` must type a tech first (several QA unit tests did not).
- `maestroFlowTexts.test.js` `flowTexts()` only parses one-line `assertVisible: "..."` / `tapOn: "..."`; texts under `extendedWaitUntil: visible:` are not checked.
- Jest has no layout engine: an overlay laid out under the map instead of over it passes every render test. React Native 0.86 has no `StyleSheet.absoluteFillObject` (only `absoluteFill`), and spreading the undefined value is silent in Jest and on devices (QA-MS-5, found only by the Android Detox run, 2026-12-25). Assert the flattened `position`/offsets of anything meant to sit over another view; `styleSheetUsage.test.js` checks that every `StyleSheet.<name>` used exists.
- Live text size changes (2026-12-26, spec 16): iOS re-measures uncapped text but keeps the old box of `maxFontSizeMultiplier` text and header custom views (clipped) until remount, so capped pieces are keyed by `textScaleKey(name, fontScale)` (QA-MS-6; a name per piece, since siblings with one shared key duplicated on each change, QA-MS-7); Android with `fontScale` in configChanges did not re-measure anything, so that line was removed (user decision). Jest can't see either: check remounts by comparing `node._fiber.stateNode` before/after `Dimensions.set`.
- Spec 17 (2026-12-26): Main's early returns (locating, error, map root) are Views at one tree position, so React reused the native view (Android kept `busy` on the error). Constant keys fix it; Jest proves it with the outermost host's `_fiber.stateNode` per transition. Any one key leaves a pair reusable only if two are missing; the retry always renders locating in between, so the direct error -> map path is a fix answering after the 15 s timeout.

**Why:** these took a few failed runs to find.
**How to apply:** use these for mobile screen or navigation tests. See [[source-text-checks]].
