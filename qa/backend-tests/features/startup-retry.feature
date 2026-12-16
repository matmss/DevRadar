@startup-retry
Feature: The first MongoDB connection at startup is retried, and the backend listens only once connected (F-5)
  As a deployer starting the backend before or together with MongoDB
  I want it to wait for MongoDB instead of exiting, and to stop at once on a misconfiguration
  So that a whole-stack start or a MongoDB restart during a deploy is not a crash loop

  # Spec dev/docs/10-startup-mongo-retry-spec.md. Every scenario runs the real backend as a
  # separate process (`node dev/backend/src/index.js`, support/backend-process.js), on 127.0.0.1
  # only, with its own MongoMemoryServer on a port chosen per scenario (not the suite's MongoDB).
  # MONGO_URI carries `serverSelectionTimeoutMS=2000`, the driver's own option, so a failed attempt
  # takes 2 s instead of 30 s; the backoff is the real one (1 s doubling, equal jitter). The
  # processes and MongoDB servers are stopped in an After hook, whatever happened.
  # Helper-level checks (schedule, classification, log text): unit/connectWithRetry.test.js.

  @smoke @regression @P1
  Scenario: A backend started before MongoDB keeps retrying, then connects, listens and serves (AC-1)
    Given MongoDB is not running yet on the port the backend will use
    When the backend process is started
    And the backend has logged 2 failed MongoDB connection attempts
    Then the backend process should still be running
    When MongoDB starts on that port
    Then the backend should log "MongoDB connected after <n> attempts" once, with n above 2
    And the backend should then log "Server listening on port <its port>" once
    And the backend's database should get the devs indexes and the TTL indexes of auth_one_time, rate_limits and account_leases
    And the backend's live event bus should have inserted its start marker in dev_events
    And a signed-in GET "/devs/me" on the backend process should answer 404 with code "dev_not_found"
    And a signed-in GET "/devs" on the backend process should answer 200
    And every retry line should have the form "MongoDB connection attempt <n> failed (MongooseServerSelectionError: Unknown, MongoNetworkError code ECONNREFUSED); retrying in <s> s"

  @regression @P1
  Scenario: Until MongoDB is connected the port refuses connections, then it serves with no restart (AC-7)
    Given MongoDB is not running yet on the port the backend will use
    When the backend process is started
    And the backend has logged 1 failed MongoDB connection attempt
    Then the backend's port should refuse connections
    When the backend has logged 2 failed MongoDB connection attempts
    Then the backend's port should refuse connections
    And the backend should not have logged "Server listening"
    When MongoDB starts on that port
    And the backend is listening
    Then GET "/no-such-route" on the backend process should answer 404 with code "not_found"
    And GET "/auth/me" without a token on the backend process should answer 401 with code "token_missing"
    # PR5 (dev/docs/08-health-endpoint-spec.md rule 2d): the health routes answer only from here on.
    And GET "/healthz" on the backend process should answer 200
    And GET "/readyz" on the backend process should answer 200 within 5 seconds
    And the backend process should still be running

  @regression @P2
  Scenario: With MongoDB up, the backend connects at the first try and logs no connection line (AC-2)
    Given MongoDB is running on the port the backend will use
    When the backend process is started
    And the backend is listening
    Then the backend should not have logged "MongoDB connect"
    And GET "/auth/me" without a token on the backend process should answer 401 with code "token_missing"

  @regression @P1
  Scenario: A malformed MONGO_URI ends the process at once with one line, before listening (AC-5)
    When the backend process is started with MONGO_URI "mongodb://"
    Then the backend process should exit with code 1 within 10 seconds of starting and within 1 second of its first line
    And the backend output should be exactly the line "MongoDB connection failed, not retrying (MongoParseError). Check MONGO_URI and the credentials."

  @regression @P1
  Scenario: A wrong password ends the process at once with one line naming only the class and code (AC-5, AC-6)
    Given MongoDB with access control is running on the port the backend will use, with user "usr-9f3" and password "pw-7q2x"
    When the backend process is started with user "usr-9f3" and password "pw-wr0ng-5z"
    Then the backend process should exit with code 1 within 10 seconds of starting and within 1 second of its first line
    And the backend output should be exactly the line "MongoDB connection failed, not retrying (MongoServerError, code 18). Check MONGO_URI and the credentials."
    And the backend output should contain none of "usr-9f3", "pw-wr0ng-5z", "mongodb://", "Authentication failed", the MongoDB address or a stack frame

  @regression @P1 @edge
  Scenario: Retry lines name no credential, host or URI (AC-6)
    When the backend process is started with MONGO_URI "mongodb://usr-9f3:pw-7q2x@host-4k1.invalid:27017/db?serverSelectionTimeoutMS=2000"
    And the backend has logged 2 failed MongoDB connection attempts
    Then the first retry line should be "MongoDB connection attempt 1 failed (MongooseServerSelectionError: Unknown, MongoNetworkError code ENOTFOUND); retrying in <s> s"
    And the backend output should contain none of "usr-9f3", "pw-7q2x", "host-4k1", "27017", "mongodb://", "getaddrinfo", ".invalid" or a stack frame
    And the backend process should still be running

  @regression @P1 @edge
  Scenario: A backend with credentials in MONGO_URI that waited for MongoDB logs none of them when it connects (AC-6)
    Given MongoDB with access control was set up on the port the backend will use, with user "usr-9f3" and password "pw-7q2x", and is stopped
    When the backend process is started with user "usr-9f3" and password "pw-7q2x"
    And the backend has logged 1 failed MongoDB connection attempt
    And that MongoDB starts again
    And the backend is listening
    Then the backend should log "MongoDB connected after <n> attempts" once, with n above 1
    And the backend output should contain none of "usr-9f3", "pw-7q2x", "mongodb://", the MongoDB address or a stack frame
    And GET "/auth/me" without a token on the backend process should answer 401 with code "token_missing"

  # Before PR6 no handler was installed and the signal killed the process (`should end by <signal>`).
  # Since PR6 (graceful shutdown, spec 09 rule 8) the handler aborts the retry and exits with code 0.
  @regression @P2 @edge
  Scenario Outline: <signal> while the first connection is retried ends the process within 1 second (AC-8)
    Given MongoDB is not running yet on the port the backend will use
    When the backend process is started
    And the backend has logged 1 failed MongoDB connection attempt
    And the backend process gets <signal>
    Then the backend process should exit with code 0 within 1000 ms of the signal
    And the backend should not have logged "Server listening"

    Examples:
      | signal  |
      | SIGTERM |
      | SIGINT  |

  @regression @P2
  Scenario: After the first connection, a MongoDB restart is the driver's job: no exit, no new attempts (AC-9)
    Given MongoDB is running on the port the backend will use
    When the backend process is started
    And the backend is listening
    And MongoDB stops
    And the backend's live event bus has logged that it is re-opening
    And that MongoDB starts again
    Then GET "/auth/me" without a token on the backend process should answer 401 with code "token_missing" within 20 seconds
    And the backend process should still be running
    And the backend should not have logged "MongoDB connect"
    And the backend should have logged "Server listening" once

  @regression @P2 @edge
  Scenario: Many failed attempts with the real driver leak nothing, and an index build started before them still runs (AC-10, rule 8)
    When the retry probe makes 15 failed attempts against a closed port, then connects to the suite's MongoDB
    Then the probe should exit by itself with code 0
    And the probe should have logged 15 retry lines and "MongoDB connected after 16 attempts"
    And the probe should have reported the Dev indexes "github_id_unique" and "github_username_unique_ci"
    And the probe output should contain no "MaxListenersExceededWarning", no "UnhandledPromiseRejection" and no other process warning

  # --- After QA's review (QA-F5-1/2 are in startup-retry-review.feature and the unit tests) ------

  @regression @P2 @edge
  Scenario: A MongoDB older than 4.4 is retried, and the retry line says why without naming the server (gap 3, AC-6)
    Given a MongoDB on the port the backend will use that answers the handshake as MongoDB 4.2
    When the backend process is started
    And the backend has logged 1 failed MongoDB connection attempt
    Then the first retry line should be "MongoDB connection attempt 1 failed (MongooseServerSelectionError: Unknown, MongoCompatibilityError); retrying in <s> s"
    And the backend output should contain none of "wire version", "MongoDB 4", "mongodb://", the MongoDB address or a stack frame
    And the backend process should still be running

  @regression @P1 @edge
  Scenario: A DNS server that refuses the SRV lookup of a mongodb+srv:// URI is retried (gap 4: DNS errors are retried)
    Given a DNS server that refuses every query
    When the backend process is started with MONGO_URI "mongodb+srv://usr-9f3:pw-7q2x@cluster0.example.test/db" and that DNS server
    And the backend has logged 2 failed MongoDB connection attempts
    Then the first retry line should be "MongoDB connection attempt 1 failed (Error, code EREFUSED); retrying in <s> s"
    And the DNS server should have been asked at least 2 times
    And the backend output should contain none of "usr-9f3", "pw-7q2x", "cluster0", "example.test", "querySrv", "mongodb+srv://" or a stack frame
    And the backend process should still be running

  @regression @P2
  Scenario: An invalid PORT ends the process before any MongoDB attempt, with one line (nit 8)
    Given MongoDB is not running yet on the port the backend will use
    When the backend process is started with PORT "99999"
    Then the backend process should exit with code 1 within 10 seconds of starting and within 1 second of its first line
    And the backend output should be exactly the line 'Invalid PORT "99999": it must be a TCP port number from 1 to 65535.'

  @regression @P2
  Scenario: A port already in use ends the process with one line once MongoDB is connected (nit 8)
    Given MongoDB is running on the port the backend will use
    And another process listens on 127.0.0.1 on a port
    When the backend process is started on that port
    Then the backend process should exit with code 1 within 15 seconds of starting and within 1 second of its first line
    And the backend output should be exactly the line "Could not listen on port <its port> (Error, code EADDRINUSE). Check PORT and that no other process uses it."

  @regression @P2 @edge
  Scenario: Without credentials, a MongoDB with access control is connected but not authorized: it listens, and MongoDB routes answer 500 (gap 5)
    # Not a connect error (the handshake needs no authentication), so nothing is retried and
    # "Server listening" is printed; the deploy guide's check GET /auth/me (section 10) catches it.
    # Since PR5 readiness does too: the ping needs no authentication, but the push bus cannot insert
    # its start marker, so it never tails (bus_not_tailing).
    Given MongoDB with access control is running on the port the backend will use, with user "usr-9f3" and password "pw-7q2x"
    When the backend process is started without credentials
    And the backend is listening
    Then GET "/auth/me" without a token on the backend process should answer 500 with code "internal_error"
    And GET "/readyz" on the backend process should answer 503 with code "not_ready"
    And the backend should not have logged "MongoDB connect"
