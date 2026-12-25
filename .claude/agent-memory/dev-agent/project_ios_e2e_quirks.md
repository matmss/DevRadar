---
name: ios-e2e-quirks
description: iOS simulator E2E gotchas (since 2026-12-08): marker testIDs, Keychain, token in debug log, Maestro flow order, label-only matching, keyboard, back button, CI-mode Metro
metadata:
  type: project
---

- react-native-maps (new arch) on iOS: `Marker`/`Callout` testIDs are not in the window; tests use the avatar `avatar-<_id>` and `callout-name` (BUG-018). Unit tests read `marker-<id>` from the Marker, so never give a child a testID starting with `marker-`.
- Keychain survives uninstall/`clearState`/`delete: true` (BUG-019, open): flows needing a signed-out start run `clearKeychain` (iOS only).
- Maestro 2.8 iOS `clearState` = uninstall + install, so the `e2eSessionTokenTaken` marker is cleared. Flows run in no fixed order (04 before 00). iOS location permission values are inuse/never; `hideKeyboard` fails on iOS. `npm run maestro -- <args>` replaces the default `maestro/` path, pass it explicitly.
- Maestro on iOS sees only accessibility elements, and an element's only text is its accessibilityLabel if set; Maestro full-matches. A Text with a label like "Localização: X" needs `.*X.*` in a flow (QA-MP1-1). Maestro ignores the keyboard covering an element: dismiss it first (tap plain text in a `keyboardShouldPersistTaps="handled"` ScrollView). native-stack v7 ignores `headerBackTitleVisible`: the iOS back button is "<prev title>", "Back" or a localized label, so chain fallbacks plus an edge swipe.
- iOS logs `setting new value <token> for key e2eSessionToken` at debug level (Detox device.log); not persisted in `log show`.
- Detox `system` API (XCUITest runner) took 2 min and backgrounded the app: don't use it. A simulator Detox booted at load 555 froze its display and showed a location alert; a fresh `simctl boot` fixed it.
- `npm run metro:e2e:ios` runs Metro with CI=1: no file watching, restart it after app edits.
- Timings: Debug build 14 min first time; Detox iOS 7/7 ~6 min incl. 3.5 min boot; Maestro 8/8 3m39s.

**Why:** each of these cost a failed run.
**How to apply:** read before touching qa/mobile-tests iOS paths. See [[ios-toolchain-on-intel-host]].
