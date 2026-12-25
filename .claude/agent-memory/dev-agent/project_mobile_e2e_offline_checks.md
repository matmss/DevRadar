---
name: mobile-e2e-offline-checks
description: How to sanity-check Detox steps and Maestro flows on the 8 GB Mac without a device (jest-cucumber step matching, maestro check-syntax with Java 17)
metadata:
  type: project
---

Without an emulator/simulator run, two offline checks still catch most E2E file mistakes:

- **Detox steps vs feature:** jest-cucumber validates scenario titles and step texts while `defineFeature` runs. Load `qa/mobile-tests/e2e/map-search.steps.js` from a scratch Node script with `Module._load` stubbing `detox` and `./support/*`, fake Jest globals (`describe` runs, `test` only records), and `DETOX_CONFIGURATION=android.emu.debug` to see the Android tag filter. A changed step text gives "Expected step #N ... to match". Needs `npm ci` in `qa/`.
- **Maestro YAML:** `~/.maestro/bin/maestro check-syntax <flow>` works with `JAVA_HOME=/usr/local/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home` (the default Java 11 makes Maestro 2 refuse to start).

A reusable checker for both steps files and both platforms was `<scratchpad>/check-steps.js` (spec 14, 2026-12-24). It stubs `detox` with a Proxy, fakes the Jest globals and sets NODE_PATH to qa/node_modules, then prints the bound scenarios (pass the steps file as qa/mobile-tests/e2e/..., resolved from cwd, not from the qa dir). Maestro's `repeat: while: notVisible ... times: N` loop passes check-syntax: use it to answer a system dialog that shows up late. A node launcher that sets JAVA_HOME and runs `maestro check-syntax` on each flow avoids env-prefix commands. Write both again if the scratchpad is gone.

Since spec 14 PR 2 (2026-12-24), `dev/tests/mobile/maestroFlowTexts.test.js` runs the real navigator through flows 03, 09 and 10 and fails if a text selector (`assertVisible`/`tapOn: "<text>"`) that matches on Android has no iOS label match (QA-MP1-1's model). Add new flows with text selectors to it.

**Why:** spec 12 (2026-12-19) added Detox/Maestro list checks that could not run on a device here (no Android emulator memory, iOS build ~14 min).
**How to apply:** run both before handing E2E changes to QA, and still report the device runs as pending. See [[project-ios-e2e-quirks]].
