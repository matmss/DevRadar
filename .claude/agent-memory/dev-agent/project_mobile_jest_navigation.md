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

**Why:** these took a few failed runs to find.
**How to apply:** use these for mobile screen or navigation tests. See [[source-text-checks]].
