---
name: android-edge-to-edge-keyboard
description: dev/mobile Android is edge-to-edge, so adjustResize does not shrink the window for the keyboard; screens with low inputs need a KeyboardAvoidingView
metadata:
  type: project
---

dev/mobile/android has `edgeToEdgeEnabled=true`. Under that, `windowSoftInputMode="adjustResize"` no longer resizes the window, and RN 0.86 / react-native-screens don't apply the IME insets to a stack screen. A form whose lower part must stay reachable with the keyboard open needs `KeyboardAvoidingView behavior="height"` on Android, with `keyboardVerticalOffset={useContext(HeaderHeightContext) ?? 0}`: the KAV frame is below the stack header but the keyboard's screenY is window-based, so without it the last header height (~80 dp) stays covered (QA-MP1-5). `@react-navigation/elements` is declared in dev/mobile since 2026-12-24 (user approved). Measuring with `measureInWindow` doesn't work in Jest: View refs there are mocked components whose methods never call back. `automaticallyAdjustKeyboardInsets` on a ScrollView is iOS-only. "Meu perfil" (MyProfile.js) does this (QA-MP1-2, 2026-12-24). The map screen never needed it because its input is at the top.

**Why:** QA found the PR 1 form covered by the keyboard on Android; unit tests rendered as iOS by default and never caught it.
**How to apply:** for any new mobile screen with inputs, handle the keyboard on both platforms, and unit-test with `Platform.OS = 'android'` too (jest-expo renders as iOS).
