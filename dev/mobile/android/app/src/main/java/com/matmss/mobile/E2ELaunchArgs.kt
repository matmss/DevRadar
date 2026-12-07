package com.matmss.mobile

import android.content.Intent
import android.os.Bundle

/**
 * E2E test builds only (qa/mobile-tests): lets a Detox or Maestro run start the app already signed
 * in. The session token arrives as the launch argument "e2eSessionToken":
 *  - Maestro `launchApp: arguments` puts it on the launch intent as a string extra;
 *  - Detox `launchApp({ launchArgs })` puts it in the "launchArgs" bundle extra.
 * It is handed to React as an initial prop of the root component, and
 * src/services/e2eLaunchSession.js stores it through the normal session path.
 *
 * Inert unless the APK was built with EXPO_PUBLIC_E2E=1 (BuildConfig.E2E_LAUNCH_ARGS, set in
 * app/build.gradle; false by default, so in every release build): then no extra is read at all.
 * The JS side has its own build-time check of the same variable. The token is never logged.
 */
object E2ELaunchArgs {
  const val TOKEN_ARG = "e2eSessionToken"
  private const val DETOX_LAUNCH_ARGS = "launchArgs"

  fun launchOptions(intent: Intent?): Bundle? {
    if (!BuildConfig.E2E_LAUNCH_ARGS || intent == null) return null
    // A malformed extras parcel throws on read; an E2E launch without a usable token is just
    // signed out.
    val token = runCatching {
      intent.getStringExtra(TOKEN_ARG) ?: intent.getBundleExtra(DETOX_LAUNCH_ARGS)?.getString(TOKEN_ARG)
    }.getOrNull() ?: return null
    return Bundle().apply { putString(TOKEN_ARG, token) }
  }
}
