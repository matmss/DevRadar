package com.matmss.mobile;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.filters.LargeTest;
import androidx.test.rule.ActivityTestRule;

import com.wix.detox.Detox;
import com.wix.detox.config.DetoxConfig;

import org.junit.Rule;
import org.junit.Test;
import org.junit.runner.RunWith;

/**
 * The instrumentation entry point Detox drives (qa/mobile-tests, `detox test`). Detox's
 * `device.launchApp()` runs `am instrument` on this test APK and waits for this test to connect
 * back to the Detox server; without it the instrumentation finds no test, exits at once, and every
 * launchApp times out (BUG-009). Launch arguments reach the app in the "launchArgs" intent extra
 * (com.wix.detox.ActivityLaunchHelper).
 */
@RunWith(AndroidJUnit4.class)
@LargeTest
public class DetoxTest {
    @Rule
    public ActivityTestRule<MainActivity> mActivityRule = new ActivityTestRule<>(MainActivity.class, false, false);

    @Test
    public void runDetoxTests() {
        DetoxConfig detoxConfig = new DetoxConfig();
        detoxConfig.idlePolicyConfig.masterTimeoutSec = 90;
        detoxConfig.idlePolicyConfig.idleResourceTimeoutSec = 60;
        // A debug build loads its JS from Metro: a cold bundle on a loaded host takes minutes.
        detoxConfig.rnContextLoadTimeoutSec = (BuildConfig.DEBUG ? 300 : 120);

        Detox.runTests(mActivityRule, detoxConfig);
    }
}
