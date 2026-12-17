@graceful-shutdown
Feature: Graceful shutdown on SIGTERM and SIGINT (multi-instance PR6)
  As a deployer doing a rolling update of several backend instances
  I want a stopping instance to leave the pool, finish its work, hand its leases back and close its sockets before it exits
  So that a release cuts no request, loses no live event and leaves no account busy on the other instances

  # Spec: dev/docs/09-graceful-shutdown-spec.md (decided 2026-12-16: drain delay 5 s, request wait 10 s,
  # ceiling 25 s; exit 1 when a wait was cut short; SIGINT skips the drain delay). dev/backend/src/shutdown.js.
  #
  # In-process scenarios: "A" is the scenario's own instance, "B" and "C" more instances
  # (testApp.js startTestInstance). "instance A shuts down gracefully" builds A's shutdown with the
  # module's seams: signals come from an emitter of the test ("instance A receives SIGTERM"), `exit`
  # only records the code and a snapshot of A's state at that moment, the log lines are recorded, and
  # A's MongoDB connection is a stand-in (the suite shares one real connection, which must stay
  # open), so step 8 is observed, not performed. Bounds are shortened; the real defaults are run by
  # the child-process scenarios at the end.
  #
  # Child-process scenarios: the real `node dev/backend/src/index.js` (support/backend-process.js,
  # 127.0.0.1 only) against a MongoMemoryServer of the scenario's own, stopped by real signals
  # (`child.kill`). The only way to prove that index.js installs the handlers and aborts the startup retry.
  # Unit level (sequencer with fake timers, config parsing, lease idle()): unit/shutdown.test.js,
  # unit/shutdownConfig.test.js, unit/accountLeases.test.js.

  # --- AC-1, AC-9 (in process) ---------------------------------------------------------------------

  @multi-instance @regression @P1
  Scenario: The first signal makes /readyz 503 at once; during the drain delay every route is still served (AC-1, AC-9)
    Given backend instances "A" and "B" share the database
    And instance "A" shuts down gracefully, with a drain delay of 1500 ms and a request wait of 1000 ms
    And I am signed in as "gaearon"
    And I registered on instance "A" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    When instance "A" receives SIGTERM
    And GET "/readyz" is called on instance "A"
    Then the response should be 503 with body '{"error":"service is not ready","code":"not_ready","details":[]}'
    When GET "/healthz" is called on instance "A"
    Then the response should be 200 with body '{"status":"ok"}'
    When I call GET "/devs/me" signed in on instance "A"
    Then the response status should be 200
    When I update my profile on instance "A" with techs "Go", latitude "-23.5512" and longitude "-46.6331"
    Then the response status should be 200
    And a new TCP connection to instance "A" should be accepted
    And instance "A" should still be listening
    And GET "/readyz" on instance "B" should still answer 200
    And instance "A" should exit with code 0 within 4000 ms of the signal
    And instance "A" should have closed its listener no sooner than 1500 ms after the signal
    And instance "A" should have run the steps "readiness, drain delay, listener, requests, sockets, bus, context, mongodb"
    And instance "A" should have closed its MongoDB connection once
    And instance "A" should have logged exactly:
      | info | Shutting down (SIGTERM)                 |
      | info | Shutdown complete; exiting with code 0 |

  @multi-instance @regression @P1
  Scenario: SIGINT skips the drain delay: the listener closes at once, the rest is the same (AC-9)
    Given backend instances "A" and "B" share the database
    And instance "A" shuts down gracefully, with a drain delay of 5000 ms and a request wait of 1000 ms
    When instance "A" receives SIGINT
    Then instance "A" should have closed its listener within 300 ms of the signal
    And a new TCP connection to instance "A" should be refused
    And instance "A" should exit with code 0 within 1500 ms of the signal
    And instance "A" should have run the steps "readiness, drain delay (skipped), listener, requests, sockets, bus, context, mongodb"

  # --- AC-2, AC-3, AC-4, AC-5 ----------------------------------------------------------------------

  @multi-instance @regression @P1
  Scenario: A profile write in flight at the signal completes, is announced on another instance and hands its lease back before the exit (AC-2)
    Given backend instances "A" and "B" share the database
    And instance "A" shuts down gracefully, with a drain delay of 100 ms and a request wait of 5000 ms
    And a signed-in client "watcher-b" is connected to instance "B" at latitude "-23.5505", longitude "-46.6333" watching techs "Go"
    And I am signed in as "gaearon"
    And I registered on instance "A" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    And instance "A" has written its events to the bus
    And the next profile write is held at the database
    When I start updating my profile on instance "A" with techs "Go", latitude "-23.5512" and longitude "-46.6331"
    And the held write has reached the database
    And instance "A" receives SIGTERM
    Then instance "A" should have closed its listener within 1000 ms of the signal
    And instance "A" should not have exited after 1000 ms
    When the held write is released
    Then my update should be answered 200 with techs "Go"
    And client "watcher-b" should receive a "dev-updated" event within 3 seconds
    And instance "A" should exit with code 0 within 5000 ms of the signal
    And when instance "A" exited, my update had been answered and client "watcher-b" had received "dev-updated"
    And when instance "A" exited, the lease of my account was stored free, its watermark naming instance "A"'s "dev-updated" bus event
    And instance "A" should have closed its MongoDB connection once

  @multi-instance @regression @P1 @edge
  Scenario: Past the listener close, new connections are refused, idle keep-alive connections are closed, and the last answers close theirs (AC-3)
    Given backend instances "A" and "B" share the database
    And instance "A" shuts down gracefully, with a drain delay of 300 ms and a request wait of 5000 ms
    And I am signed in as "gaearon"
    And I registered on instance "A" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    And an idle keep-alive connection to instance "A" has served GET "/healthz"
    And the next profile write is held at the database
    When I start updating my profile on instance "A" over a keep-alive connection, with techs "Go", latitude "-23.5512" and longitude "-46.6331"
    And the held write has reached the database
    And instance "A" receives SIGTERM
    Then the idle keep-alive connection should still be open after 200 ms
    And instance "A" should have closed its listener within 1000 ms of the signal
    And a new TCP connection to instance "A" should be refused
    And the idle keep-alive connection should be closed within 500 ms
    When the held write is released
    Then my update should be answered 200 with techs "Go"
    And that answer should carry "Connection: close" and its connection should be closed within 500 ms
    And instance "A" should exit with code 0 within 5000 ms of the signal

  @multi-instance @regression @P1
  Scenario: A write in flight at the signal is on the bus before its lease is released, so a third instance gets the account's events in database order (AC-4)
    Given backend instances "A" and "B" share the database
    And backend instance "C" starts
    And instance "A" shuts down gracefully, with a drain delay of 100 ms and a request wait of 5000 ms
    And a signed-in client "watcher-c" is connected to instance "C" at latitude "-23.5505", longitude "-46.6333" watching techs "ReactJS"
    And I am signed in as "gaearon"
    And I registered on instance "A" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    And instance "A" has written its events to the bus
    And the next profile write is held at the database
    And the next bus write of instance "A" takes 500 ms
    When I start updating my profile on instance "A" with techs "ReactJS", latitude "-23.5512" and longitude "-46.6331"
    And the held write has reached the database
    And instance "A" receives SIGTERM
    And I start deleting my profile on instance "B" in the background
    And the held write is released
    Then my update should be answered 200 with techs "ReactJS"
    And my delete in the background should be answered 204
    And client "watcher-c" should have received "new-dev, dev-updated, dev-deleted" in that order
    And instance "A" should exit with code 0 within 5000 ms of the signal

  @multi-instance @regression @P1 @edge
  Scenario: A request stuck past the request wait is cut short with one warning; its lease is released by the close and the exit code is 1 (AC-5)
    Given backend instances "A" and "B" share the database
    And instance "A" shuts down gracefully, with a drain delay of 100 ms and a request wait of 300 ms
    And I am signed in as "gaearon"
    And I registered on instance "A" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    And the next profile write is held at the database
    When I start updating my profile on instance "A" with techs "Go", latitude "-23.5512" and longitude "-46.6331"
    And the held write has reached the database
    And instance "A" receives SIGTERM
    Then instance "A" should exit with code 1 within 3000 ms of the signal
    And instance "A" should have logged exactly:
      | info | Shutting down (SIGTERM)                                                                                          |
      | warn | Shutdown: requests or profile writes still running after 300 ms (their account leases are released next); continuing |
      | info | Shutdown complete; exiting with code 1                                                                          |
    And instance "A" should have run the steps "readiness, drain delay, listener, requests (cut short), sockets, bus, context, mongodb"
    And when instance "A" exited, no account lease was held

  # Step 6 waits for accountLeases.idle(): a hand-back still being written (here 500 ms late) is
  # waited for, so the lease is stored free with its watermark before the exit. If step 6 only
  # waited for the bus, the exit would come first and the lease would stay held (up to 15 s).
  @multi-instance @regression @P2 @edge
  Scenario: Step 6 waits for a lease hand-back still being written: the lease is free, with its watermark, before the exit (AC-2, rule 6)
    Given backend instances "A" and "B" share the database
    And instance "A" shuts down gracefully, with a drain delay of 0 ms and a request wait of 5000 ms
    And I am signed in as "gaearon"
    And I registered on instance "A" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    And instance "A" has written its events to the bus
    And instance "A" has handed its account leases back
    And the next account lease hand-back takes 500 ms
    And the next profile write is held at the database
    When I start updating my profile on instance "A" with techs "Go", latitude "-23.5512" and longitude "-46.6331"
    And the held write has reached the database
    And instance "A" receives SIGTERM
    And the held write is released
    Then my update should be answered 200 with techs "Go"
    And instance "A" should exit with code 0 within 3000 ms of the signal
    And when instance "A" exited, the lease of my account was stored free, its watermark naming instance "A"'s "dev-updated" bus event

  # --- AC-6, AC-7, AC-8, AC-11 ---------------------------------------------------------------------

  @multi-instance @regression @P1 @edge
  Scenario Outline: The ceiling ends a stuck shutdown with code 1, and nothing runs after the exit (AC-6: <stuck>)
    Given backend instances "A" and "B" share the database
    And instance "A" shuts down gracefully, with a drain delay of 0 ms, a request wait of 5000 ms and a ceiling of 800 ms
    And I am signed in as "gaearon"
    And I registered on instance "A" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    And <stuck>
    When instance "A" receives SIGTERM
    Then instance "A" should exit with code 1 between 800 and 1300 ms after the signal
    And instance "A" should have logged exactly:
      | info | Shutting down (SIGTERM)                                                 |
      | warn | Shutdown: not done after 800 ms (SHUTDOWN_TIMEOUT_MS); exiting with code 1 |
    And instance "A" should run no further step within 500 ms

    Examples:
      | stuck                                                                  |
      | a profile update of mine on instance "A" never gets past the database  |
      | the MongoDB connection of instance "A" never closes                    |

  @multi-instance @regression @P1
  Scenario: A socket connected through the load balancer moves to the other instance by itself and gets its pushes (AC-7)
    Given backend instances "A" and "B" share the database
    And instance "A" shuts down gracefully, with a drain delay of 100 ms and a request wait of 1000 ms
    And a TCP load balancer sends each new connection to instance "A", or to instance "B" when "A" refuses it
    And a client "mobile" with default reconnection is connected through the load balancer over WebSocket at latitude "-23.5505", longitude "-46.6333" watching techs "ReactJS"
    And instance "A" should have 1 live subscription near latitude "-23.5505", longitude "-46.6333" for techs "ReactJS"
    And instance "B" should have 0 live subscriptions near latitude "-23.5505", longitude "-46.6333" for techs "ReactJS"
    When instance "A" receives SIGTERM
    Then client "mobile" should have been disconnected with reason "transport close" within 3000 ms
    And client "mobile" should have reconnected by itself within 5000 ms
    And instance "B" should have 1 live subscription near latitude "-23.5505", longitude "-46.6333" for techs "ReactJS"
    And instance "A" should exit with code 0 within 5000 ms of the signal
    And when instance "A" exited, it had 0 sockets connected
    When I am signed in as "gaearon"
    And I register on instance "B" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    Then client "mobile" should receive a "new-dev" event within 3 seconds

  # A client that never answers the WebSocket close (a phone gone silent; ws would wait 30 s) is
  # dropped when step 5's 2 s bound ends. Nothing is lost by that, so the exit code stays 0
  # (coordinator's decision for the user, 2026-12-16; spec section 8).
  @multi-instance @regression @P1 @edge
  Scenario: A socket that never answers the close is dropped after 2 s, with one line, and the exit code stays 0 (AC-7, step 5)
    Given backend instances "A" and "B" share the database
    And instance "A" shuts down gracefully, with a drain delay of 0 ms and a request wait of 1000 ms
    And a WebSocket client that never answers the close frame is connected to instance "A"
    When instance "A" receives SIGTERM
    Then the silent WebSocket client should have got a close frame and still be connected 1500 ms after the signal
    And the silent WebSocket client should be disconnected between 1900 and 3000 ms after the signal
    And instance "A" should exit with code 0 within 3500 ms of the signal
    And instance "A" should have logged exactly:
      | info | Shutting down (SIGTERM)                                                            |
      | info | Shutdown: dropped 1 socket connection(s) still open after 2000 ms; continuing |
      | info | Shutdown complete; exiting with code 0                                            |
    And instance "A" should have run the steps "readiness, drain delay (skipped), listener, requests, sockets, bus, context, mongodb"

  @multi-instance @regression @P1 @edge
  Scenario Outline: A second signal while the shutdown waits exits at once with code 1 (AC-8: <first>, then <second>, during <where>)
    Given backend instances "A" and "B" share the database
    And instance "A" shuts down gracefully, with a drain delay of <drain> ms and a request wait of 10000 ms
    And I am signed in as "gaearon"
    And I registered on instance "A" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    And the next profile write is held at the database
    And I start updating my profile on instance "A" with techs "Go", latitude "-23.5512" and longitude "-46.6331"
    And the held write has reached the database
    When instance "A" receives <first>
    And 300 ms pass
    And instance "A" receives <second>
    Then instance "A" should exit with code 1 within 100 ms of the last signal
    And instance "A" should have logged exactly:
      | info | Shutting down (<first>)                                 |
      | warn | Shutdown: second signal (<second>); exiting now with code 1 |
    And instance "A" should have stopped during the step "<where>"
    And instance "A" should run no further step within 500 ms

    Examples:
      | first   | second  | drain | where       |
      | SIGTERM | SIGTERM | 5000  | drain delay |
      | SIGTERM | SIGINT  | 5000  | drain delay |
      | SIGINT  | SIGINT  | 5000  | requests    |
      | SIGTERM | SIGTERM | 0     | requests    |

  @multi-instance @regression @P2
  Scenario: The shutdown is harmless after the test hooks' context close, and calling it never exits the test process (AC-11)
    Given backend instances "A" and "B" share the database
    And instance "A" shuts down gracefully, with a drain delay of 0 ms and a request wait of 1000 ms
    And the server context of instance "A" was already closed
    When instance "A" receives SIGTERM
    Then instance "A" should exit with code 0 within 3000 ms of the signal
    And instance "A" should have run the steps "readiness, drain delay (skipped), listener, requests, sockets, bus, context, mongodb"
    And the test process should still be running

  # --- Child processes: the real index.js (AC-6, AC-9, AC-10, AC-12, spec rule 8) -------------------

  # These reuse startup-retry.feature's process and MongoDB steps (startup-retry.steps.js; its hooks
  # run for @backend-process too) and add the shutdown settings and a probe line printed when the
  # backend's mongoose connection closes (fixtures/shutdown/mongoose-close-probe.js).

  @backend-process @smoke @regression @P1
  Scenario: SIGTERM with the default timings: 503 at once, the listener closes after 5 s, exit 0 with everything handed back (AC-10, AC-9)
    Given MongoDB is running on the port the backend will use
    And the backend process is started with the default shutdown settings
    And the backend is listening
    And GET "/readyz" on the backend process should answer 200 within 5 seconds
    And a developer is stored in the backend process's database, and its bus documents are counted
    And MongoDB should see a connection from the backend process
    When the backend process gets SIGTERM
    Then GET "/readyz" on the backend process should answer 503 within 500 ms of the signal
    And the backend process's port should keep accepting connections until 5000 ms after the signal, then refuse them
    And the backend process should exit with code 0 within 10000 ms of the signal
    And the backend process should have logged, in this order: "Shutting down (SIGTERM)", "[probe] mongoose connection closed", "Shutdown complete; exiting with code 0"
    And the backend process should have logged exactly these lines on stderr:
      | Readiness: not ready (draining), GET /readyz answers 503 |
    And no account lease should be held in the backend process's database, and the developer and the bus documents should be untouched
    And MongoDB should see no connection from the backend process within 2 seconds

  @backend-process @regression @P1
  Scenario: SIGINT with the default timings skips the drain delay (AC-9)
    Given MongoDB is running on the port the backend will use
    And the backend process is started with the default shutdown settings
    And the backend is listening
    And GET "/readyz" on the backend process should answer 200 within 5 seconds
    When the backend process gets SIGINT
    Then the backend process's port should refuse connections within 1000 ms of the signal
    And the backend process should exit with code 0 within 2000 ms of the signal
    And the backend process should have logged, in this order: "Shutting down (SIGINT)", "[probe] mongoose connection closed", "Shutdown complete; exiting with code 0"

  @backend-process @regression @P1 @edge
  Scenario: A second signal to the real process exits at once with code 1 (AC-8)
    Given MongoDB is running on the port the backend will use
    And the backend process is started with the default shutdown settings
    And the backend is listening
    When the backend process gets SIGTERM
    And 500 ms pass
    And the backend process gets SIGTERM
    Then the backend process should exit with code 1 within 500 ms of the signal
    And the backend process should have logged, in this order: "Shutting down (SIGTERM)", "Shutdown: second signal (SIGTERM); exiting now with code 1"
    And the backend should not have logged "Shutdown complete"

  @backend-process @regression @P1 @edge
  Scenario: With MongoDB unresponsive and a request stuck, the real process still exits with code 1 within its ceiling (AC-6)
    Given MongoDB is running on the port the backend will use
    And the backend process is started with SHUTDOWN_DRAIN_DELAY_MS "0", SHUTDOWN_REQUEST_WAIT_MS "1000" and SHUTDOWN_TIMEOUT_MS "9000"
    And the backend is listening
    And GET "/readyz" on the backend process should answer 200 within 5 seconds
    And the backend's MongoDB is paused
    And a signed-in PUT "/devs/me" is sent to the backend process without waiting for its answer
    And 500 ms pass
    When the backend process gets SIGTERM
    Then the backend process should exit with code 1 within 10000 ms of the signal
    And the backend process should have logged the warning "Shutdown: requests or profile writes still running after 1000 ms (their account leases are released next); continuing"

  @backend-process @regression @P2
  Scenario: Invalid shutdown settings fall back to their defaults with one startup warning each; a drain delay of 0 is skipped (AC-12)
    Given MongoDB is running on the port the backend will use
    And the backend process is started with SHUTDOWN_DRAIN_DELAY_MS "0", SHUTDOWN_REQUEST_WAIT_MS "-1" and SHUTDOWN_TIMEOUT_MS "abc"
    And the backend is listening
    Then the backend process should have logged exactly these lines on stderr:
      | Shutdown configuration warning: SHUTDOWN_REQUEST_WAIT_MS="-1" is not a whole number of milliseconds from 0 to 2147483647; using the default, 10000 |
      | Shutdown configuration warning: SHUTDOWN_TIMEOUT_MS="abc" is not a whole number of milliseconds from 0 to 2147483647; using the default, 25000    |
    When the backend process gets SIGTERM
    Then the backend process's port should refuse connections within 1000 ms of the signal
    And the backend process should exit with code 0 within 3000 ms of the signal

  @backend-process @regression @P2
  Scenario: A ceiling below the sum of the bounds is raised to it, with one startup warning (AC-12)
    Given MongoDB is running on the port the backend will use
    And the backend process is started with SHUTDOWN_DRAIN_DELAY_MS "0", SHUTDOWN_REQUEST_WAIT_MS "1000" and SHUTDOWN_TIMEOUT_MS "1000"
    And the backend is listening
    Then the backend process should have logged exactly these lines on stderr:
      | Shutdown configuration warning: SHUTDOWN_TIMEOUT_MS=1000 is lower than the sum of the shutdown steps' bounds (9000); using 9000 |

  @backend-process @regression @P1
  Scenario: A signal while the first MongoDB connection is retried stops the retry: nothing listens, exit 0 (spec rule 8)
    Given MongoDB is not running yet on the port the backend will use
    And the backend process is started with the default shutdown settings
    And the backend has logged 1 failed MongoDB connection attempt
    When the backend process gets SIGTERM
    Then the backend process should exit with code 0 within 1000 ms of the signal
    And the backend process should have logged, in this order: "Shutting down (SIGTERM)", "[probe] mongoose connection closed", "Shutdown complete; exiting with code 0"
    And the backend should not have logged "Server listening"
    And the backend should not have logged "MongoDB connection attempt 2"
    And the backend's port should refuse connections
