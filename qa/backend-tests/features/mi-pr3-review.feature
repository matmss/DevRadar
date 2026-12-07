@multi-instance @mi-pr3-review
Feature: QA review of multi-instance PR3 (one account's writes serialized across instances by a MongoDB lease)
  As QA reviewing feat/mi-pr3-account-lease
  I want the account lease to keep one account's writes and live events in order without
  stalling requests or blocking an account
  So that scaling out never reorders, delays or locks out a developer's profile

  # Reuses multi-instance.steps.js, account-lease.steps.js, push-bus.steps.js and
  # shared-auth.steps.js. New steps: mi-pr3-review.steps.js. Instance "A" of "backend instances A
  # and B share the database" is the scenario's own instance, with the production lease times
  # (5 s acquire budget, 2 s publish wait); the "with account leases of ..." variant builds both
  # with shorter times.

  Background:
    Given the developer database is empty

  # QA-MI3-1. accountLeases.js claims "watchers on every instance get one account's events in its
  # database order": the lease is released only once the holder's bus insert is done. But the next
  # holder delivers its own event to its LOCAL sockets at once (devEvents.js announce -> deliver),
  # while the previous holder's event reaches those sockets only when this instance's tailer reads
  # it from the bus. Any tail lag (an awaitData round, a busy event loop, a cursor re-open, which
  # backs off 100 ms to 5 s) lets the newer event overtake the older one there: a watcher on B sees
  # dev-deleted, then dev-updated, and the deleted dev's marker comes back (the ghost marker the
  # local queue was built against, QA-AUTH5). Only a third instance (DEV's scenario) is ordered.
  # The step "instance B holds the next event it receives from the bus" models that tail lag.
  @integration @regression @P1
  Scenario: QA-MI3-1 A watcher on the instance that makes the next write gets the account's events in database order
    Given backend instances "A" and "B" share the database
    And a signed-in client "watcher-b" is connected to instance "B" at latitude "-23.5505", longitude "-46.6333" watching techs "ReactJS"
    And I am signed in as "gaearon"
    And I registered on instance "A" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    And client "watcher-b" should have received "new-dev" in that order
    And instance "B" holds the next event it receives from the bus
    When I update my profile on instance "A" with techs "ReactJS", latitude "-23.5512" and longitude "-46.6331"
    Then the response status should be 200
    When instance "B" has received the held event
    And I delete my profile on instance "B"
    Then the response status should be 204
    When instance "B" is released
    Then client "watcher-b" should have received "new-dev, dev-updated, dev-deleted" in that order

  # QA-MI3-2. "Bounded waits give 503 profile_busy": the acquire budget (acquireTimeoutMs, 5 s)
  # starts in accountLeases.hold, i.e. when a write reaches the HEAD of its local queue, not when it
  # arrives. While another instance holds (or a crashed one left) the account's lease, every write
  # queued behind the first waits for the full budget of each one ahead of it: the k-th answers
  # 503 after k x 5 s (the 3rd after 15 s), past the web client's 10 s timeout (web
  # services/api.js) and the mobile one's 15 s, so clients see a timeout, not "Perfil ocupado".
  # Here with a 500 ms budget: answers at about 500, 1000, 1500, 2000 ms.
  @regression @P2
  Scenario: QA-MI3-2 Writes queued behind a busy lease are answered 503 within one bounded wait each
    Given backend instances "A" and "B" share the database, with account leases of 15000 ms renewed every 5000 ms, waiting at most 500 ms
    And I am signed in as "gaearon"
    And I registered on instance "A" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    And another instance holds the lease of my account for 60 seconds
    When 4 profile updates of mine are sent to instance "A" at once
    Then every one of them should be answered 503 profile_busy within 1200 ms of being sent

  # QA-MI3-2, at sign-in. POST /auth/token runs the login refresh in the same local queue: behind
  # two writes waiting on a busy lease it answers only after three budgets (15 s with the defaults).
  # The web client has given up after 10 s and the one-time code is spent: sign-in fails where it
  # worked before PR3.
  @regression @P2
  Scenario: QA-MI3-2 A sign-in queued behind writes waiting on a busy lease still answers within one bounded wait
    Given backend instances "A" and "B" share the database, with account leases of 15000 ms renewed every 5000 ms, waiting at most 500 ms
    And I am signed in as "gaearon"
    And I registered on instance "A" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    And "gaearon" has a one-time sign-in code from instance "A"
    And another instance holds the lease of my account for 60 seconds
    When 2 profile updates of mine are sent to instance "A" at once
    And that code is redeemed on instance "A" right after them
    Then the sign-in should answer 200 within 1200 ms

  # QA-MI3-3. A lease is free only once expiresAt <= $$NOW. Nothing bounds how far ahead a stored
  # expiresAt may be, so a lease written just before mongod's clock stepped back (NTP correction, a
  # VM restore) stays held for the step on top of the lease length, and a hand-edited date stays
  # held until that date (the TTL index waits for it too). Every write of the account answers 503
  # after waiting 5 s, and every sign-in waits 5 s, for that long. No live holder ever stores more
  # than $$NOW + leaseMs (acquire and renew both write exactly that), so an acquire can cut a
  # longer expiry back to $$NOW + leaseMs without taking a live lease away from its holder.
  @edge @regression @P2
  Scenario Outline: QA-MI3-3 A lease dated further ahead than one lease length blocks the account for one lease length at most
    Given backend instances "A" and "B" share the database, with account leases of 15000 ms renewed every 5000 ms, waiting at most 300 ms
    And I am signed in as "gaearon"
    And I registered on instance "A" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    And <lease>
    When I update my profile on instance "B" with techs "Go", latitude "-23.5512" and longitude "-46.6331"
    And 16 seconds pass
    And I update my profile on instance "B" with techs "Go", latitude "-23.5512" and longitude "-46.6331"
    Then the response status should be 200
    And no account lease should be stored

    Examples:
      | lease                                                                                                   |
      | another instance holds the lease of my account, written just before MongoDB's clock stepped back by 3600 seconds |
      | a hand-edited lease of my account expires on "2999-01-01T00:00:00Z"                                    |

  # QA-MI3-4. Single-instance behaviour should be unchanged apart from the extra round trips. But
  # hold() awaits settle() (the bus inserts of the write, at most publishWaitMs = 2 s) BEFORE the
  # task's result goes back to the controller, so the HTTP answer of every write now waits for its
  # live event to be written to the bus. Before PR3 the answer never waited for the bus. With a slow
  # bus every PUT/POST/DELETE (and a sign-in that displaces) answers about 2 s late, and one
  # account's queued writes on one instance add up 2 s each. Only the NEXT lease holder needs to
  # wait for the publish; the answer does not.
  @regression @P2
  Scenario: QA-MI3-4 A slow bus delays the live event, not the answer to the write
    Given backend instances "A" and "B" share the database
    And I am signed in as "gaearon"
    And I registered on instance "A" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    And instance "A" has written its events to the bus
    And the next bus write of instance "A" takes 3000 ms
    When I time an update of my profile on instance "A"
    Then the response status should be 200
    And it should have been answered within 500 ms

  # QA-MI3-5. Starvation. After a release the holder's next local write asks for the lease at once
  # (the local queue hands over with no backoff), while the other instance polls every 5 to 200 ms:
  # it only wins if its poll lands in the round trip between the delete and the next acquire. An
  # instance with a steady stream of one account's writes keeps the lease until the stream stops,
  # even for writes that arrived after the other instance's; that one answers 503 after 5 s.
  # Here B's update arrives while A runs its first write and should get its turn after a few of
  # A's writes at most; it waits the whole 2 s budget instead.
  @regression @P3
  Scenario: QA-MI3-5 A busy instance does not starve another instance's write of the same account
    Given backend instances "A" and "B" share the database, with account leases of 15000 ms renewed every 5000 ms, waiting at most 2000 ms
    And I am signed in as "gaearon"
    And I registered on instance "A" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    And every profile write takes 150 ms at the database
    When instance "A" gets an update of my profile every 120 ms for 2600 ms
    And 60 ms later an update of my profile is sent to instance "B"
    Then that update should be answered 200 within 1500 ms

  # QA-MI3-6. Sign-in waits for the whole acquire budget (5 s, the default) when the account's
  # lease is held elsewhere, e.g. left by a crashed instance (up to 15 s), although the login
  # refresh is best effort and the sign-in succeeds without it anyway. Before PR3 a sign-in never
  # waited for another instance. A shorter budget for the best-effort refresh would keep sign-in
  # fast.
  @regression @P3
  Scenario: QA-MI3-6 Sign-in is not held for the full write budget by a lease held elsewhere
    Given backend instances "A" and "B" share the database
    And I am signed in as "gaearon"
    And "gaearon" has a one-time sign-in code from instance "A"
    And another instance holds the lease of my account for 60 seconds
    When that code is redeemed on instance "A"
    Then the sign-in should answer 200 within 2000 ms

  # --- Re-check at 687e6d5 (DEV's fixes for QA-MI3-1..6) ------------------------------------------

  # QA-MI3-7. QA-MI3-4 is fixed for one write only. hold() now answers before the bus wait and the
  # release, but the local queue keeps the account's key until they are done (`settled`), so the
  # NEXT write of the account on the same instance still waits for the previous write's bus insert
  # (up to publishWaitMs, 2 s) before it even starts. With a slow bus a burst of one account's
  # writes on one instance answers 2 s apart again (the k-th after (k-1) x 2 s), and a sign-in
  # right after a profile write waits for it too. The local order does not need this wait: the
  # instance's bus is one FIFO, so its next publish is behind the previous one anyway; only another
  # instance's next holder does.
  @regression @P2
  Scenario: QA-MI3-7 A slow bus does not delay the next write of the same account on the same instance
    Given backend instances "A" and "B" share the database
    And I am signed in as "gaearon"
    And I registered on instance "A" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    And instance "A" has written its events to the bus
    And the next bus write of instance "A" takes 3000 ms
    When 2 profile updates of mine are sent to instance "A" at once
    Then every one of them should be answered 200 within 800 ms of being sent

  # QA-MI3-8. The watermark fence is bounded by watermarkWaitMs (2 s): when this instance's tailer
  # lags longer (a cursor re-open backs off up to 5 s after repeated errors, and the tailer's state
  # stays "tailing" meanwhile), the next holder pushes its own event and the previous holder's
  # arrives later, so the watcher on B sees dev-deleted, then dev-updated: the ghost marker of
  # QA-MI3-1 again. Documented as a residual, but avoiding it needs no unbounded wait: an event that
  # arrives from the bus after a newer local push of the same account could be dropped for the
  # local sockets instead of pushed out of order.
  @integration @regression @P3
  Scenario: QA-MI3-8 A tailer lagging past the watermark wait does not bring a deleted dev back on the next holder's sockets
    Given backend instances "A" and "B" share the database
    And a signed-in client "watcher-b" is connected to instance "B" at latitude "-23.5505", longitude "-46.6333" watching techs "ReactJS"
    And I am signed in as "gaearon"
    And I registered on instance "A" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    And client "watcher-b" should have received "new-dev" in that order
    And instance "B" holds the next event it receives from the bus
    When I update my profile on instance "A" with techs "ReactJS", latitude "-23.5512" and longitude "-46.6331"
    Then the response status should be 200
    When instance "B" has received the held event
    And I delete my profile on instance "B"
    Then the response status should be 204
    When 2500 ms pass
    And instance "B" is released
    Then client "watcher-b" should not have received "dev-updated" after "dev-deleted"

  # QA-MI3-9. QA-MI3-3 again, on the waiter registration (QA-MI3-5's handoff). A registration
  # stays live while waiterAt > $$NOW - handoffMs, with no upper bound: a waiterAt written just
  # before mongod's clock stepped back (or hand-edited) keeps a FREE lease reserved for a waiter
  # that is long gone, for the size of the step (or until the date). Nobody else may take it, so
  # every write of the account answers 503 after its wait and every sign-in waits 1 s, for that
  # long. expiresAt is clamped to $$NOW + leaseMs since 687e6d5; waiterAt is not bounded at all.
  # A live waiter sets waiterAt = $$NOW at every poll, so a registration dated ahead of $$NOW can
  # only be such a leftover.
  @edge @regression @P2
  Scenario Outline: QA-MI3-9 A waiter registration dated ahead of MongoDB's clock reserves a free lease for one handoff at most
    Given backend instances "A" and "B" share the database, with account leases of 15000 ms renewed every 5000 ms, waiting at most 2000 ms
    And I am signed in as "gaearon"
    And I registered on instance "A" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    And <registration>
    When I update my profile on instance "B" with techs "Go", latitude "-23.5512" and longitude "-46.6331"
    Then the response status should be 200
    And no account lease should be stored

    Examples:
      | registration                                                                                                        |
      | a gone waiter is registered on the free lease of my account, just before MongoDB's clock stepped back by 3600 seconds |
      | a gone waiter is registered on the free lease of my account until "2999-01-01T00:00:00Z"                             |
