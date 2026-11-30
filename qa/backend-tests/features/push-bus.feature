@multi-instance @push-bus
Feature: Live pushes reach the sockets of every backend instance (multi-instance PR2)
  As a developer watching the map, connected to whichever backend instance the load balancer picked
  I want every new, updated and deleted developer near me to show up live
  So that scaling the backend out to several instances changes nothing I can see

  # "A" is the scenario's own instance and "B" another one (multi-instance.feature's harness), both
  # tailing the bus: the MongoDB capped collection dev_events (dev/backend/src/services/devEventBus.js).
  # A write on one instance is pushed to its own matching sockets at once, then published to the bus;
  # every other instance matches it against its own sockets (isNearby + techs), as for local ones.
  # The bus is never emptied between scenarios (hooks.js): an instance only delivers events published
  # after its own start marker. Places: São Paulo (-23.55, -46.63) and Rio de Janeiro (-22.91, -43.17)
  # are about 360 km apart, far outside the 10 km radius.

  Background:
    Given the developer database is empty
    And backend instances "A" and "B" share the database
    And I am signed in as "gaearon"

  @integration @regression @P1
  Scenario: dev-updated from another instance follows the new position and techs
    Given a signed-in client "old-place-b" is connected to instance "B" at latitude "-23.5505", longitude "-46.6333" watching techs "ReactJS"
    And a signed-in client "new-place-b" is connected to instance "B" at latitude "-22.9068", longitude "-43.1729" watching techs "Node.js"
    When I register on instance "A" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    Then client "old-place-b" should receive a "new-dev" event within 3 seconds
    When I update my profile on instance "A" with techs "Node.js", latitude "-22.9070" and longitude "-43.1730"
    Then the response status should be 200
    And client "new-place-b" should receive a "dev-updated" event within 3 seconds
    And client "old-place-b" should receive exactly 0 "dev-updated" events within 1 seconds
    And client "new-place-b" should have received only "dev-updated"

  @integration @regression @P1
  Scenario: dev-deleted from another instance goes to the sockets of the last position and techs
    Given a signed-in client "there-b" is connected to instance "B" at latitude "-23.5505", longitude "-46.6333" watching techs "ReactJS"
    And a signed-in client "elsewhere-b" is connected to instance "B" at latitude "-22.9068", longitude "-43.1729" watching techs "ReactJS"
    And I registered on instance "A" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    When I delete my profile on instance "A"
    Then the response status should be 204
    And client "there-b" should receive a "dev-deleted" event within 3 seconds
    And client "there-b" should have received "new-dev, dev-deleted" in that order
    And client "elsewhere-b" should have received nothing within 1 seconds

  @integration @regression @P1
  Scenario: A remote socket receives exactly the payloads a local socket receives
    Given a signed-in client "watcher-a" is connected to instance "A" at latitude "-23.5505", longitude "-46.6333" watching techs "ReactJS"
    And a signed-in client "watcher-b" is connected to instance "B" at latitude "-23.5505", longitude "-46.6333" watching techs "ReactJS"
    When I register on instance "A" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    And I update my profile on instance "A" with techs "ReactJS, Node.js", latitude "-23.5512" and longitude "-46.6331"
    And I delete my profile on instance "A"
    Then client "watcher-b" should have received "new-dev, dev-updated, dev-deleted" in that order
    And client "watcher-a" should have received "new-dev, dev-updated, dev-deleted" in that order
    And clients "watcher-a" and "watcher-b" should have received identical payloads

  @integration @regression @P2
  Scenario: The payloads of a hand-edited dev with a string _id are identical on both instances
    Given my developer profile is stored with the string _id "hand-edited-gaearon" at latitude "-23.5510" and longitude "-46.6330" with techs "ReactJS"
    And a signed-in client "watcher-a" is connected to instance "A" at latitude "-23.5505", longitude "-46.6333" watching techs "ReactJS"
    And a signed-in client "watcher-b" is connected to instance "B" at latitude "-23.5505", longitude "-46.6333" watching techs "ReactJS"
    When I update my profile on instance "A" with techs "ReactJS", latitude "-23.5512" and longitude "-46.6331"
    Then the response status should be 200
    When I delete my profile on instance "A"
    Then the response status should be 204
    And client "watcher-b" should have received "dev-updated, dev-deleted" in that order
    And clients "watcher-a" and "watcher-b" should have received identical payloads
    And every payload client "watcher-b" received should have _id "hand-edited-gaearon"

  @integration @regression @P2
  Scenario: Remote sockets that do not match get nothing
    Given a signed-in client "match-b" is connected to instance "B" at latitude "-23.5505", longitude "-46.6333" watching techs "ReactJS"
    And a signed-in client "far-b" is connected to instance "B" at latitude "-22.9068", longitude "-43.1729" watching techs "ReactJS"
    And a signed-in client "other-tech-b" is connected to instance "B" at latitude "-23.5505", longitude "-46.6333" watching techs "Go"
    When I register on instance "A" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    Then client "match-b" should receive a "new-dev" event within 3 seconds
    And client "far-b" should have received nothing within 1 seconds
    And client "other-tech-b" should have received nothing within 0 seconds

  @integration @regression @P1
  Scenario: One account's events reach another instance in the order of its writes, even with a slow bus write
    Given a signed-in client "watcher-b" is connected to instance "B" at latitude "-23.5505", longitude "-46.6333" watching techs "ReactJS"
    And the next bus write of instance "A" takes 300 ms
    When I register on instance "A" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    And I update my profile on instance "A" with techs "ReactJS", latitude "-23.5512" and longitude "-46.6331"
    And I delete my profile on instance "A"
    Then client "watcher-b" should have received "new-dev, dev-updated, dev-deleted" in that order

  @integration @regression @P1
  Scenario: An instance started later does not replay earlier events
    Given a signed-in client "watcher-a" is connected to instance "A" at latitude "-23.5505", longitude "-46.6333" watching techs "ReactJS"
    And I registered on instance "A" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    And client "watcher-a" should receive a "new-dev" event within 2 seconds
    And instance "A" has written its events to the bus
    When backend instance "C" starts
    And a signed-in client "watcher-c" is connected to instance "C" at latitude "-23.5505", longitude "-46.6333" watching techs "ReactJS"
    Then client "watcher-c" should have received nothing within 1 seconds
    When I update my profile on instance "A" with techs "ReactJS", latitude "-23.5512" and longitude "-46.6331"
    Then client "watcher-c" should receive a "dev-updated" event within 3 seconds
    And client "watcher-c" should have received only "dev-updated"

  @integration @regression @P1
  Scenario: A failed bus write does not fail the request, and local sockets still get the push
    Given a signed-in client "watcher-a" is connected to instance "A" at latitude "-23.5505", longitude "-46.6333" watching techs "ReactJS"
    And a signed-in client "watcher-b" is connected to instance "B" at latitude "-23.5505", longitude "-46.6333" watching techs "ReactJS"
    And the server's warnings and errors are captured
    And the next bus write of instance "A" fails
    When I register on instance "A" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    Then the response status should be 200
    And client "watcher-a" should receive a "new-dev" event within 2 seconds
    And client "watcher-b" should have received nothing within 1 seconds
    And the server should have logged 1 line containing "could not publish 1 event(s)"
    And no captured log line should contain the developer's data or a session token
    When I update my profile on instance "A" with techs "ReactJS", latitude "-23.5512" and longitude "-46.6331"
    Then client "watcher-b" should receive a "dev-updated" event within 3 seconds

  @regression @P2
  Scenario: A pre-existing bus collection that is not capped disables the bus instead of crashing
    Given a collection "dev_events_not_capped" that is not capped holds 1 document
    And the server's warnings and errors are captured
    And a signed-in client "watcher-b" is connected to instance "B" at latitude "-23.5505", longitude "-46.6333" watching techs "ReactJS"
    When backend instance "C" starts with the bus collection "dev_events_not_capped"
    Then instance "C" should run without the bus
    And the server should have logged 1 line containing "\"dev_events_not_capped\" exists but is not capped"
    Given a signed-in client "watcher-c" is connected to instance "C" at latitude "-23.5505", longitude "-46.6333" watching techs "ReactJS"
    When I register on instance "C" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    Then the response status should be 200
    And client "watcher-c" should receive a "new-dev" event within 2 seconds
    And client "watcher-b" should have received nothing within 1 seconds
    And the collection "dev_events_not_capped" should still not be capped and hold 1 document

  @regression @P1
  Scenario: Closing an instance stops its tailing cursor
    Then the database should have 1 tailing bus cursor of instance "A"
    And the database should have 1 tailing bus cursor of instance "B"
    When instance "B" is closed
    Then instance "B" should not be tailing the bus
    And the database should have 0 tailing bus cursors of instance "B"
    And the database should have 1 tailing bus cursor of instance "A"
    Given a signed-in client "watcher-a" is connected to instance "A" at latitude "-23.5505", longitude "-46.6333" watching techs "ReactJS"
    When I register on instance "A" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    Then the response status should be 200
    And client "watcher-a" should receive a "new-dev" event within 2 seconds

  @integration @regression @P2
  Scenario: A tailing cursor killed on the database is re-opened, without losing or repeating events
    Given a signed-in client "watcher-b" is connected to instance "B" at latitude "-23.5505", longitude "-46.6333" watching techs "ReactJS"
    And I registered on instance "A" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    And client "watcher-b" should receive a "new-dev" event within 3 seconds
    And the server's warnings and errors are captured
    When the tailing bus cursor of instance "B" is killed on the database
    And I update my profile on instance "A" with techs "ReactJS", latitude "-23.5512" and longitude "-46.6331"
    Then the response status should be 200
    And client "watcher-b" should receive a "dev-updated" event within 3 seconds
    And client "watcher-b" should have received "new-dev, dev-updated" in that order
    And the database should have 1 tailing bus cursor of instance "B"
    And the server should have logged 1 line containing "Live event bus"

  @integration @regression @P2
  Scenario: A bus collection dropped under running instances is created again and pushes resume
    Given a signed-in client "watcher-b" is connected to instance "B" at latitude "-23.5505", longitude "-46.6333" watching techs "ReactJS"
    And the server's warnings and errors are captured
    When the bus collection is dropped on the database
    Then the bus collection should be capped again within 3 seconds
    And instance "A" has re-opened its bus cursor since the drop
    And instance "B" has re-opened its bus cursor since the drop
    When I register on instance "A" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    Then client "watcher-b" should receive a "new-dev" event within 6 seconds
    And no captured log line should contain the developer's data or a session token

  @integration @regression @P2
  Scenario: Failing bus reads back off instead of spinning, and the events published meanwhile still arrive
    Given a signed-in client "watcher-b" is connected to instance "B" at latitude "-23.5505", longitude "-46.6333" watching techs "ReactJS"
    And the server's warnings and errors are captured
    And opening a bus cursor on instance "B" fails with a network error
    When the tailing bus cursor of instance "B" is killed on the database
    And I register on instance "A" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    And 1500 ms pass
    Then instance "B" should have tried to open a bus cursor between 2 and 6 times
    And client "watcher-b" should have received nothing within 0 seconds
    When opening a bus cursor on instance "B" works again
    Then client "watcher-b" should receive a "new-dev" event within 6 seconds
    And no captured log line should contain the developer's data or a session token

  @integration @regression @P2
  Scenario: An instance that fell behind the capped bus continues from the latest event
    Given a capped bus collection "dev_events_tiny" that keeps at most 3 documents
    And the server's warnings and errors are captured
    And backend instance "C" starts with the bus collection "dev_events_tiny"
    And backend instance "D" starts with the bus collection "dev_events_tiny"
    And a signed-in client "watcher-c" is connected to instance "C" at latitude "-23.5505", longitude "-46.6333" watching techs "ReactJS"
    And instance "C" holds the next event it receives from the bus
    When I register on instance "D" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    And instance "C" has received the held event
    And I update my profile on instance "D" 5 times
    And instance "D" has written its events to the bus
    And instance "C" is released
    Then the server should log a line containing "fell behind" within 3 seconds
    When instance "C" has re-opened its bus cursor
    And I update my profile on instance "D" with techs "ReactJS, Rust", latitude "-23.5512" and longitude "-46.6331"
    Then client "watcher-c" should have received "new-dev, dev-updated" in that order
    And the last event client "watcher-c" received should list the techs "ReactJS, Rust"
    And no captured log line should contain the developer's data or a session token

  # mongod gives an insert its ts before the insert takes its place in the collection, so under
  # concurrent writers documents sit out of ts order (QA measured up to 1 s with 8 writers). A
  # re-open starts OVERLAP_SECONDS (5 s) before the last delivered ts, deduplicated by _id.
  @integration @regression @P2
  Scenario: A re-open still delivers an event committed late with a ts up to a few seconds older
    Given a capped bus collection "dev_events_lag" that keeps at most 1000 documents
    And backend instance "C" starts with the bus collection "dev_events_lag"
    And backend instance "D" starts with the bus collection "dev_events_lag"
    And a signed-in client "watcher-c" is connected to instance "C" at latitude "-23.5505", longitude "-46.6333" watching techs "ReactJS"
    And 4500 ms pass
    When I register on instance "D" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    Then client "watcher-c" should receive a "new-dev" event within 3 seconds
    When the tailing bus cursor of instance "C" is killed on the database
    And an event for the place of "watcher-c" with a ts 3 seconds older than the newest bus event is written to "dev_events_lag"
    Then client "watcher-c" should have received "new-dev, new-dev" in that order
    And the last event client "watcher-c" received should have _id "qa-lagging-event"

  # QA-MI2-3 follow-up: a document's own ts never moves the resume point past the server's "now",
  # so an event published while the cursor is down still arrives (nothing is mistaken for a clock
  # step back and skipped).
  @integration @regression @P2
  Scenario: After a bus event dated in the future, an event published while the cursor is down still arrives
    Given a capped bus collection "dev_events_future" that keeps at most 1000 documents
    And backend instance "C" starts with the bus collection "dev_events_future"
    And backend instance "D" starts with the bus collection "dev_events_future"
    And a signed-in client "watcher-c" is connected to instance "C" at latitude "-23.5505", longitude "-46.6333" watching techs "ReactJS"
    And the server's warnings and errors are captured
    When a bus event dated one hour ahead, matching no socket, is written to "dev_events_future"
    And I register on instance "D" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    Then client "watcher-c" should receive a "new-dev" event within 3 seconds
    Given opening a bus cursor on instance "C" fails with a network error
    When the tailing bus cursor of instance "C" is killed on the database
    And I update my profile on instance "D" with techs "ReactJS", latitude "-23.5512" and longitude "-46.6331"
    And instance "D" has written its events to the bus
    And opening a bus cursor on instance "C" works again
    Then client "watcher-c" should receive a "dev-updated" event within 6 seconds
    And the server should have logged 0 lines containing "clock went back"

  @integration @regression @P2
  Scenario: An event that fails to be pushed is skipped without stopping the ones after it
    Given a signed-in client "watcher-b" is connected to instance "B" at latitude "-23.5505", longitude "-46.6333" watching techs "ReactJS"
    And the server's warnings and errors are captured
    And instance "B" fails to push the next event it receives from the bus
    When I register on instance "A" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    And I update my profile on instance "A" with techs "ReactJS", latitude "-23.5512" and longitude "-46.6331"
    Then client "watcher-b" should have received "dev-updated" in that order
    And the server should have logged 1 line containing "skipped an event document"
    And the server should have logged 0 lines containing "tailing failed"
    And the database should have 1 tailing bus cursor of instance "B"

  # The re-open dedupe memory is keyed by the document's _id (extended JSON, type included), not
  # by its ts: two documents may carry the same ts (a hand-written one, or a mongod clock step), and
  # both are events.
  @integration @regression @P2
  Scenario: Two bus events with the same ts but different _ids are both delivered
    Given a capped bus collection "dev_events_same_ts" that keeps at most 1000 documents
    And backend instance "C" starts with the bus collection "dev_events_same_ts"
    And a signed-in client "watcher-c" is connected to instance "C" at latitude "-23.5505", longitude "-46.6333" watching techs "ReactJS"
    When 2 events for the place of "watcher-c" with the same ts, just after the newest bus document, are written to "dev_events_same_ts"
    Then client "watcher-c" should have received "new-dev, new-dev" in that order
    And the last event client "watcher-c" received should have _id "qa-same-ts-2"
