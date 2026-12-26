@graceful-shutdown @graceful-shutdown-review
Feature: QA review of multi-instance PR6 (graceful shutdown on SIGTERM and SIGINT)
  As QA reviewing feat/graceful-shutdown
  I want every request the instance has started to get its answer and its lease, and a signal before the first connection to just exit
  So that a rolling deploy never performs a write without answering it, never runs a write after its leases and bus are closed, and reports exit codes that mean something

  # Spec dev/docs/09-graceful-shutdown-spec.md (AC-2, AC-3, rule 6, rule 8, section 8). Reuses the
  # in-process shutdown steps of graceful-shutdown.steps.js, account-lease.steps.js's held write and
  # startup-retry.steps.js's child-process steps; new steps: graceful-shutdown-review.steps.js.
  # Unit-level twin (configuration): unit/shutdownReview.test.js (QA-S-2).

  # QA-S-1. shutdown.js step 3 sets `Connection: close` on EVERY response not yet written. With
  # HTTP/1.1 pipelining, Node has already emitted 'request' for the second request on the connection
  # (its handler runs: here a second PUT, which is written and pushed), but the first answer's
  # `Connection: close` makes Node destroy the socket right after it (`_last`), so the second answer
  # is never written. The shutdown reports exit code 0. Spec section 8 says such a request "is served
  # (with Connection: close), not refused": it is served, but never answered. (Two PUTs of one
  # account, not PUT + DELETE: which handler reaches the queue first varies, and a DELETE first
  # would make the PUT a 404 that never reaches the held write.)
  @multi-instance @regression @P2 @edge
  Scenario: A request pipelined behind an answer that gets "Connection: close" still gets its own answer (QA-S-1)
    Given backend instances "A" and "B" share the database
    And instance "A" shuts down gracefully, with a drain delay of 0 ms and a request wait of 5000 ms
    And I am signed in as "gaearon"
    And I registered on instance "A" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    And the next profile write is held at the database
    When I pipeline two PUT "/devs/me" with techs "Go" then "Rust" on one connection to instance "A"
    And the held write has reached the database
    And instance "A" receives SIGTERM
    And the held write is released
    Then the pipelined connection should get 2 answers, with status 200 then 200, within 3000 ms
    And instance "A" should exit with code 0 within 5000 ms of the signal

  # QA-S-3. Step 4 tracks a request by its response's 'close' event, which Node also emits when the
  # CLIENT hangs up, while the handler is still running. A PUT whose client gave up while the
  # handler was still before writesByAccount (its rate-limit round trip, or inLoginOrder's login
  # lookup, which runs before it queues the write, and again between its rounds) is in neither
  # count, so step 4 ends at once and steps 5 to 8 run under it. Released before context.close(),
  # the write takes a lease that step 7 then releases without a watermark, and its bus event is
  # dropped silently (publish() after bus.stop() returns null): written, never announced to other
  # instances, exit code 0. Released after (this scenario), it never happens: 503 to nobody.
  @multi-instance @regression @P2 @edge
  Scenario: A profile write whose client hung up before it reached the account queue is still waited for (QA-S-3)
    Given backend instances "A" and "B" share the database
    And instance "A" shuts down gracefully, with a drain delay of 0 ms and a request wait of 5000 ms
    And I am signed in as "gaearon"
    And I registered on instance "A" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    And the next login lookup of a profile write is held
    When I start updating my profile on instance "A" with techs "Go" and hang up once the login lookup is reached
    And instance "A" receives SIGTERM
    Then instance "A" should not have exited after 500 ms
    When the held login lookup is released
    Then instance "A" should exit with code 0 within 5000 ms of the signal
    And my stored profile should have techs "Go" within 1000 ms

  # QA-S-4. Before the first connection, step 8 calls mongoose.connection.close(), which waits for a
  # connection attempt in flight (readyState "connecting") to end: with MongoDB down, an attempt lasts
  # serverSelectionTimeoutMS (30 s by default; 20 s here), so the step is always cut short at 2 s and
  # the exit code is 1, with "the MongoDB connection did not close within 2000 ms". During an outage
  # the process spends most of its time in attempts (30 s each, against waits of 1 to 30 s), so this
  # is the usual outcome of a signal, not the exception; DEV's startup-retry scenarios only signal
  # during the backoff wait. Nothing is connected or held, so there is nothing to wait for: the driver
  # client's close(true) ends the attempt at once (it rejects with MongoTopologyClosedError, which
  # connectWithRetry turns into its AbortError). It waits for the signal handler, not a fixed delay:
  # on a loaded machine Node took longer than 1500 ms to load the backend, and the SIGTERM killed it.
  @backend-process @regression @P2 @edge
  Scenario: A signal during the first MongoDB connection attempt exits at once with code 0 (QA-S-4)
    Given the backend process is started with MONGO_URI "mongodb://127.0.0.1:1/devradar_retry?serverSelectionTimeoutMS=20000"
    And the backend has installed its signal handlers
    And 500 ms pass
    When the backend process gets SIGTERM
    Then the backend process should exit with code 0 within 1000 ms of the signal
    And the backend should not have logged "MongoDB connection attempt 1"
    And the backend should not have logged "Server listening"
