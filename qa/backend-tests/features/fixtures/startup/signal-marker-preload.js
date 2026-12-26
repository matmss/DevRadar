// Preloaded (`node -r`) into every backend process of support/backend-process.js: once the backend
// registers its SIGTERM handler (index.js, createShutdown, just before the first connection attempt
// starts in the same tick), it writes the file named in DEVRADAR_TEST_SIGNAL_MARKER. A scenario that
// signals the process before it logs anything waits for that file instead of a fixed delay: on a
// loaded machine Node can take longer than any delay to load the backend, and a SIGTERM before the
// handler exists kills the process by default (QA-S-4 flake, 2026-12-25). Writes nothing else.
const fs = require('fs');

const marker = process.env.DEVRADAR_TEST_SIGNAL_MARKER;
if (marker) {
  const original = process.on;
  let written = false;
  const watch = function (event, ...rest) {
    const result = original.call(this, event, ...rest);
    if (event === 'SIGTERM' && !written) {
      written = true;
      fs.writeFileSync(marker, 'installed\n');
    }
    return result;
  };
  process.on = watch;
  process.addListener = watch;
}
