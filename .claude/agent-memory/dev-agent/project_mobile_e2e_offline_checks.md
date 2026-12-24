---
name: mobile-e2e-offline-checks
description: How to sanity-check Detox steps and Maestro flows on the 8 GB Mac without a device (jest-cucumber step matching, maestro check-syntax with Java 17)
metadata:
  type: project
---

Without an emulator/simulator run, two offline checks still catch most E2E file mistakes:

- **Detox steps vs feature:** jest-cucumber validates scenario titles and step texts while `defineFeature` runs. Load `qa/mobile-tests/e2e/map-search.steps.js` from a scratch Node script with `Module._load` stubbing `detox` and `./support/*`, fake Jest globals (`describe` runs, `test` only records), and `DETOX_CONFIGURATION=android.emu.debug` to see the Android tag filter. A changed step text gives "Expected step #N ... to match". Needs `npm ci` in `qa/`.
- **Maestro YAML:** `~/.maestro/bin/maestro check-syntax <flow>` works with `JAVA_HOME=/usr/local/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home` (the default Java 11 makes Maestro 2 refuse to start).

**Why:** spec 12 (2026-12-19) added Detox/Maestro list checks that could not run on a device here (no Android emulator memory, iOS build ~14 min).
**How to apply:** run both before handing E2E changes to QA, and still report the device runs as pending. See [[project-ios-e2e-quirks]].
