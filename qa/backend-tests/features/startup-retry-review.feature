@startup-retry
Feature: QA review of the startup MongoDB retry: real transient errors are retried (spec 10, F-5)
  As a deployer whose MongoDB restarts during a deploy
  I want the backend to keep retrying whatever form the driver's network error takes
  So that a MongoDB going away at the wrong moment is not a crash

  # QA review of branch fix/startup-mongo-retry. The backend runs as a child process
  # (support/backend-process.js, as in startup-retry.feature). Its MongoDB is a fake one
  # (support/fake-mongod.js) that answers the driver's handshake, so the timing below is exact.
  # Helper-level checks (and the DNS timeout case, QA-F5-1, which takes about 50 s end to end):
  # unit/connectWithRetryReview.test.js.

  @regression @edge @P2
  Scenario: A MongoDB that goes away while the first connection is being set up is retried, not fatal (QA-F5-2)
    # The driver's monitor gets a handshake answer, so the server is selected; the pool's own
    # connection gets its answer 1.5 s late, after the monitor's next heartbeat (500 ms) found the
    # server gone and cleared the pool. The driver then throws MongoPoolClearedError, a
    # MongoNetworkError subclass. Every later connection is closed at once (MongoDB stays down).
    Given a MongoDB that drops while the backend's first connection is being set up
    When the backend process is started
    And the backend has logged 1 failed MongoDB connection attempt
    Then the first retry line should be "MongoDB connection attempt 1 failed (MongoPoolClearedError); retrying in <s> s"
    And the backend process should still be running
    And the backend should not have logged "not retrying"
