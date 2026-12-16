// Preloaded (`node -r`) into the backend processes startup-retry.feature spawns, so that
// dev/backend/src/index.js, which listens on `PORT` without a host, listens on 127.0.0.1 like
// every other test server (BUG-013, support/loopback.js). It changes the host only. Kept outside
// features/support/ so that Cucumber does not load it a second time.
require('../../support/loopback');
