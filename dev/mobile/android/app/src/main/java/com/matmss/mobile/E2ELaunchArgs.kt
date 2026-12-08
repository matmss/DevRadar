package com.matmss.mobile

import android.content.Intent

import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.uimanager.ViewManager

/**
 * E2E test builds only (qa/mobile-tests): lets a Detox or Maestro run start the app already signed
 * in. The session token arrives as the launch argument "e2eSessionToken":
 *  - Maestro `launchApp: arguments` puts it on the launch intent as a string extra;
 *  - Detox `launchApp({ launchArgs })` puts it in the "launchArgs" bundle extra.
 * MainActivity captures it here, and src/services/e2eLaunchSession.js takes it once through the
 * DevRadarE2ELaunchArgs module and stores it through the normal session path. It is NOT passed as
 * a root component prop: React Native logs those in debug builds ("Running "main" with {...}").
 *
 * Inert unless a non-release APK was built with EXPO_PUBLIC_E2E=1 (BuildConfig.E2E_LAUNCH_ARGS,
 * app/build.gradle; pinned false in the release build type): otherwise no extra is read, and
 * MainApplication does not even register the module. The JS side checks the same variable and
 * __DEV__. Captured only on a fresh launch (MainActivity: no saved state; here: not relaunched from
 * Recents, which re-delivers the original intent), taken once. The token is never logged.
 */
object E2ELaunchArgs {
  const val TOKEN_ARG = "e2eSessionToken"
  private const val DETOX_LAUNCH_ARGS = "launchArgs"

  @Volatile private var pendingToken: String? = null

  /** Keeps the launch token of `intent` for JS (E2E builds only); a launch without one clears it. */
  fun capture(intent: Intent?) {
    if (!BuildConfig.E2E_LAUNCH_ARGS) return
    // A relaunch from Recents (e.g. after the process died) carries the first launch's extras.
    if (intent != null && (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) {
      pendingToken = null
      return
    }
    // A malformed extras parcel throws on read; an E2E launch without a usable token is just
    // signed out.
    pendingToken = runCatching {
      intent?.getStringExtra(TOKEN_ARG) ?: intent?.getBundleExtra(DETOX_LAUNCH_ARGS)?.getString(TOKEN_ARG)
    }.getOrNull()
  }

  /** The captured token, once: later calls answer null. */
  fun take(): String? {
    if (!BuildConfig.E2E_LAUNCH_ARGS) return null
    synchronized(this) {
      val token = pendingToken
      pendingToken = null
      return token
    }
  }
}

/** JS: NativeModules.DevRadarE2ELaunchArgs.takeSessionToken() -> Promise<string | null>. */
class E2ELaunchArgsModule(context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
  override fun getName(): String = "DevRadarE2ELaunchArgs"

  @ReactMethod
  fun takeSessionToken(promise: Promise) {
    promise.resolve(E2ELaunchArgs.take())
  }
}

/** Registered by MainApplication only when BuildConfig.E2E_LAUNCH_ARGS is true. */
class E2ELaunchArgsPackage : ReactPackage {
  override fun createNativeModules(context: ReactApplicationContext): List<NativeModule> =
    listOf(E2ELaunchArgsModule(context))

  override fun createViewManagers(context: ReactApplicationContext): List<ViewManager<*, *>> = emptyList()
}
