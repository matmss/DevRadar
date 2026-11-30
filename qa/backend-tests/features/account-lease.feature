@multi-instance
Feature: One account's writes are serialized across backend instances (multi-instance PR3)
  As the team running several backend instances on one MongoDB
  I want a write of one GitHub account to wait for that account's write running on any other instance
  So that profile writes and their live events keep one order however requests are spread

  # Each instance keeps its local FIFO queue per account (utils/keyedQueue.js) and, under it, takes a
  # lease per account in MongoDB (account_leases, utils/accountLeases.js): { _id: "github_id:<id>",
  # owner: <random token>, expiresAt: MongoDB's clock + lease }. A held write keeps its lease by
  # renewing it; a waiting write polls with a jittered backoff for a bounded time, then answers 503
  # profile_busy. Across instances the order is not the arrival order, only one at a time.
  # Instances "A" and "B" (and "C") run in this process (support/testApp.js startTestInstance); a
  # scenario that needs short lease times builds both with them.

  Background:
    Given the developer database is empty

  @regression @P1
  Scenario: Writes of different accounts on two instances do not wait for each other
    Given backend instances "A" and "B" share the database
    And I am signed in as "gaearon"
    And I registered on instance "A" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    And account "alice" is signed in
    And account "alice" registers on instance "B"
    And the response status should be 200
    And the next profile delete is held at the database
    When I start deleting my profile on instance "A"
    And account "alice" updates its profile on instance "B"
    Then the response status should be 200
    And it should have been answered within 1000 ms
    When account "alice" deletes its profile on instance "B"
    Then the response status should be 204
    And it should have been answered within 1000 ms
    When the held delete is released
    Then the response status should be 204
    And no account lease should be stored

  @regression @P1
  Scenario: A lease held elsewhere past the bounded wait answers 503 profile_busy and is left alone
    Given backend instances "A" and "B" share the database, with account leases of 15000 ms renewed every 5000 ms, waiting at most 300 ms
    And I am signed in as "gaearon"
    And I registered on instance "A" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    And another instance holds the lease of my account for 60 seconds
    When I update my profile on instance "A" with techs "Go", latitude "-23.5512" and longitude "-46.6331"
    Then the response should be 503 profile_busy, retry after 1 second
    When I delete my profile on instance "B"
    Then the response should be 503 profile_busy, retry after 1 second
    When I register on instance "B" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    Then the response should be 503 profile_busy, retry after 1 second
    And the lease of my account should still belong to the other instance
    And instance "A" should hold no account lease
    And instance "B" should hold no account lease

  @regression @P1
  Scenario: Sign-in still succeeds while the account's lease is held elsewhere
    Given backend instances "A" and "B" share the database, with account leases of 15000 ms renewed every 5000 ms, waiting at most 300 ms
    And I am signed in as "gaearon"
    And another instance holds the lease of my account for 60 seconds
    And the server's warnings and errors are captured
    When "gaearon" signs in on instance "A"
    Then the response should carry a session token for "gaearon"
    And the server should have logged 1 line containing "Could not refresh the developer login at sign-in"
    And the lease of my account should still belong to the other instance

  @regression @P1
  Scenario: A MongoDB error while taking a lease fails closed with 500 internal_error, not 503
    Given backend instances "A" and "B" share the database
    And I am signed in as "gaearon"
    And I registered on instance "A" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    And the server log is captured
    And the next account lease acquire fails
    When I update my profile on instance "B" with techs "Go", latitude "-23.5512" and longitude "-46.6331"
    Then the response status should be 500
    And the response should be a JSON error with code "internal_error"
    And the response should have no Retry-After header
    And the lease acquire should have been tried once
    And the captured server log should report a failed "account_leases acquire" without its key
    And no account lease should be stored
    When I update my profile on instance "B" with techs "Go", latitude "-23.5512" and longitude "-46.6331"
    Then the response status should be 200

  @regression @P2
  Scenario: Sign-in still succeeds when MongoDB fails the lease
    Given backend instances "A" and "B" share the database
    And the server's warnings and errors are captured
    And the next account lease acquire fails
    When "gaearon" signs in on instance "A"
    Then the response should carry a session token for "gaearon"
    And the server should have logged 1 line containing "Could not refresh the developer login at sign-in: account_leases acquire failed"

  @regression @P1
  Scenario: The expired lease of a crashed instance is taken over
    Given backend instances "A" and "B" share the database, with account leases of 15000 ms renewed every 5000 ms, waiting at most 300 ms
    And I am signed in as "gaearon"
    And I registered on instance "A" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    And a crashed instance left the lease of my account, expired 1 seconds ago
    When I update my profile on instance "B" with techs "Go", latitude "-23.5512" and longitude "-46.6331"
    Then the response status should be 200
    And no account lease should be stored

  @regression @P2
  Scenario: A lease expires by MongoDB's clock: once its time has passed it is taken over
    Given backend instances "A" and "B" share the database, with account leases of 15000 ms renewed every 5000 ms, waiting at most 300 ms
    And I am signed in as "gaearon"
    And I registered on instance "A" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    And another instance holds the lease of my account for 30 seconds
    When I update my profile on instance "A" with techs "Go", latitude "-23.5512" and longitude "-46.6331"
    Then the response should be 503 profile_busy, retry after 1 second
    When 31 seconds pass
    And I update my profile on instance "A" with techs "Go", latitude "-23.5512" and longitude "-46.6331"
    Then the response status should be 200
    And no account lease should be stored

  @edge @P3
  Scenario Outline: A hand-edited lease whose expiry is no date is taken over instead of blocking the account
    Given backend instances "A" and "B" share the database, with account leases of 15000 ms renewed every 5000 ms, waiting at most 300 ms
    And I am signed in as "gaearon"
    And I registered on instance "A" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    And a hand-edited lease of my account whose expiry is <expiry>
    When I update my profile on instance "B" with techs "Go", latitude "-23.5512" and longitude "-46.6331"
    Then the response status should be 200
    And no account lease should be stored

    Examples:
      | expiry                    |
      | a BSON Timestamp          |
      | the string "2999-01-01"   |

  @regression @P1
  Scenario: A write that outlasts its lease keeps it by renewing, and the other instance keeps waiting
    Given backend instances "A" and "B" share the database, with account leases of 600 ms renewed every 100 ms, waiting at most 4000 ms
    And I am signed in as "gaearon"
    And I registered on instance "A" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    And the next profile delete is held at the database
    When I start deleting my profile on instance "A"
    And another delete of my profile is sent to instance "B"
    Then the lease of my account should keep its owner for 1500 ms, never expiring
    And that delete should still be waiting after 100 ms
    When the held delete is released
    Then the response status should be 204
    And that delete should be answered 404 with code "dev_not_found"
    And no account lease should be stored

  @regression @P1
  Scenario: A lost lease is logged and never released by its old holder
    Given backend instances "A" and "B" share the database, with account leases of 600 ms renewed every 100 ms, waiting at most 2000 ms
    And I am signed in as "gaearon"
    And I registered on instance "A" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    And the server's warnings and errors are captured
    And the next profile delete is held at the database
    When I start deleting my profile on instance "A"
    And another instance takes over the lease of my account
    Then the server should log a line containing "Account lease: lost the lease of github_id" within 2 seconds
    When the held delete is released
    Then the response status should be 204
    And the lease of my account should still belong to the other instance
    And instance "A" should hold no account lease
    And the server should have logged 1 line containing "lost the lease of github_id"
    And no captured log line should contain the developer's data or a session token

  @regression @P1
  Scenario: A displacement on one instance waits for the displaced account's write on the other, without deadlock
    Given backend instances "A" and "B" share the database
    And account "alice-old" has a profile showing the login "alice", confirmed by GitHub 3600 seconds ago
    And account "alice-old" is signed in as "alice", read from GitHub 7200 seconds ago
    And account "alice" is signed in
    And the next profile write is held at the database
    When account "alice-old" starts updating its profile on instance "B"
    And the held write has reached the database
    And account "alice" starts registering on instance "A"
    Then the request of account "alice" should still be waiting after 500 ms
    When the held write is released
    Then the request of account "alice-old" should be answered 200 within 3000 ms
    And the request of account "alice" should be answered 200 within 3000 ms
    And account "alice" should have a profile showing the login "alice"
    And the profile of account "alice-old" should have been displaced
    And no account lease should be stored

  @regression @P1
  Scenario: Two accounts swapping logins on two instances at once take their leases in one order, without deadlock
    Given backend instances "A" and "B" share the database, with account leases of 15000 ms renewed every 5000 ms, waiting at most 1500 ms
    And account "swap-x" has a profile showing the login "swap-a", confirmed by GitHub 3600 seconds ago
    And account "swap-y" has a profile showing the login "swap-b", confirmed by GitHub 3600 seconds ago
    And account "swap-x" is signed in as "swap-b", read from GitHub 20 seconds ago
    And account "swap-y" is signed in as "swap-a", read from GitHub 10 seconds ago
    And the first two account leases taken wait up to 300 ms for each other
    When account "swap-x" starts updating its profile on instance "A"
    And account "swap-y" starts updating its profile on instance "B"
    Then the request of account "swap-x" should be answered 200 within 4000 ms
    And the request of account "swap-y" should be answered 200 within 4000 ms
    And no account lease should be stored

  @integration @regression @P1
  Scenario: One account's events reach a third instance in database order when its writes move between instances
    Given backend instances "A" and "B" share the database
    And backend instance "C" starts
    And a signed-in client "watcher-c" is connected to instance "C" at latitude "-23.5505", longitude "-46.6333" watching techs "ReactJS"
    And I am signed in as "gaearon"
    And I registered on instance "A" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    And instance "A" has written its events to the bus
    And the next bus write of instance "A" takes 500 ms
    When I update my profile on instance "A" with techs "ReactJS", latitude "-23.5512" and longitude "-46.6331"
    Then the response status should be 200
    When I delete my profile on instance "B"
    Then the response status should be 204
    And client "watcher-c" should have received "new-dev, dev-updated, dev-deleted" in that order

  @regression @P2
  Scenario: A slow bus holds an account's lease (not its answer) for the bounded publish wait only
    Given backend instances "A" and "B" share the database, waiting at most 200 ms for live events
    And account "gaearon" is signed in
    And account "gaearon" registers on instance "A"
    And the response status should be 200
    And instance "A" has written its events to the bus
    And the server's warnings and errors are captured
    And the next bus write of instance "A" takes 3000 ms
    When account "gaearon" updates its profile on instance "A"
    Then the response status should be 200
    And it should have been answered within 500 ms
    And the server should log a line containing "were not on the bus after 200 ms; releasing its lease anyway" within 2 seconds
    And the server should have logged 1 line containing "were not on the bus after 200 ms"
    And no account lease should be stored

  @regression @P2
  Scenario: Closing an instance releases its leases and refuses new ones
    Given backend instances "A" and "B" share the database
    And I am signed in as "gaearon"
    And I registered on instance "A" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    And the next profile delete is held at the database
    When I start deleting my profile on instance "A"
    Then instance "A" should hold the lease of my account
    When instance "A" is closed
    Then instance "A" should hold no account lease
    And no account lease should be stored
    And instance "A" should refuse new account leases
    When I delete my profile on instance "B"
    Then the response status should be 204
    And the held delete is released without waiting for its answer

  @regression @P2
  Scenario: A lease stores only the account key, an owner token and an expiry by MongoDB's clock
    Given backend instances "A" and "B" share the database
    And I am signed in as "gaearon"
    And I registered on instance "A" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    And the server clock runs 3600 seconds ahead of MongoDB's
    And the next profile delete is held at the database
    When I start deleting my profile on instance "A"
    Then every stored lease should hold only its key, an owner token and its expiry
    And the lease of my account should expire at most 15000 ms after MongoDB's now
    And the account_leases collection should have a TTL index on "expiresAt"
    When the held delete is released
    Then the response status should be 204
    And no account lease should be stored
