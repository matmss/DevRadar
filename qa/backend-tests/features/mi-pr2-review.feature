@multi-instance @push-bus @mi-pr2-review
Feature: QA review of multi-instance PR2 (live pushes shared through the dev_events capped collection)
  As QA reviewing feat/mi-pr2-push-bus
  I want the push bus and the WebSocket-only mobile client to survive real clients and bad data
  So that scaling out never silently stops live updates

  # Reuses multi-instance.steps.js, push-bus.steps.js, shared-auth.steps.js and cors.steps.js.
  # New steps: mi-pr2-review.steps.js. Bus scenarios run on scratch bus collections (instances "C"
  # and "D", dropped after the scenario by push-bus.steps.js), so a hand-written document never
  # reaches the real dev_events other scenarios tail.

  Background:
    Given the developer database is empty
    And backend instances "A" and "B" share the database
    And I am signed in as "gaearon"

  # QA-MI2-1. dev/mobile/src/services/socket.js now uses transports: ['websocket']. React Native's
  # native WebSocket always sends an Origin header: on Android WebSocketModule.kt adds
  # "origin: http(s)://<api host>:<port>" when none is given (getDefaultOrigin), on iOS SocketRocket
  # does the same. The backend's Socket.io allowRequest (config/cors.js isOriginAllowed) refuses any
  # Origin that is not in CORS_ORIGINS, and the API's own origin never is (the defaults are the web
  # dev servers; .env.example says the native app sends no Origin). Before PR2 the app opened with
  # HTTP long-polling (React Native's XHR sends no Origin) and upgraded: engine.io skips
  # allowRequest for an upgrade that carries a sid, so the same Origin on the WebSocket was fine.
  # WebSocket-only has no sid, so allowRequest runs and the native app's live updates are refused
  # (connect_error "websocket error", retried forever), on one instance or many.
  @integration @regression @P1
  Scenario: QA-MI2-1 A WebSocket-only native client that sends its backend URL as Origin is accepted
    When a native app client connects to instance "A" with WebSocket only, sending the backend's own origin like React Native
    Then that native app connection should be accepted

  # Control for QA-MI2-1: what the app did before PR2 (polling first without an Origin, then the
  # same native WebSocket with the backend's own Origin as the upgrade) is accepted and upgraded.
  @integration @regression @P2
  Scenario: QA-MI2-1 control: the pre-PR2 native client (polling, then upgrade with that Origin) is accepted
    When a native app client connects to instance "A" polling first, then upgrading with the backend's own origin like React Native
    Then that native app connection should be accepted
    And that native app connection should have upgraded to WebSocket

  # QA-MI2-2. devEventBus.js tail(): wellFormed() is checked, then `String(doc._id)` runs outside
  # the try around onEvent. A bus document whose _id cannot be turned into a string (here an
  # embedded _id with a "toString" field) throws a TypeError there: the cursor is closed, the
  # loop backs off and re-opens from the same point, reads the same document first, and throws
  # again, forever. Every running instance stops delivering every later event (one "tailing
  # failed (TypeError)" warning every 5 s), although the header promises malformed documents are
  # skipped.
  @edge @regression @P2
  Scenario: QA-MI2-2 One bus document with an unusable _id does not stop the deliveries after it
    Given a scratch bus collection "dev_events_qa_poison" for this scenario
    And backend instance "C" starts with the bus collection "dev_events_qa_poison"
    And backend instance "D" starts with the bus collection "dev_events_qa_poison"
    And a signed-in client "watcher-c" is connected to instance "C" at latitude "-23.5505", longitude "-46.6333" watching techs "ReactJS"
    And the server's warnings and errors are captured
    When a bus document whose _id cannot be turned into a string is written to "dev_events_qa_poison"
    And I register on instance "D" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    Then the response status should be 200
    And client "watcher-c" should receive a "new-dev" event within 3 seconds

  # QA-MI2-3. The resume point trusts `ts` from the document. mongod only fills in an EMPTY
  # Timestamp; any other value is stored as written. A bus event whose ts lies in the future (a
  # hand-written or foreign document, or every event written before mongod restarted with its
  # clock stepped back) becomes `last`; the next re-open (any network blip, a killed cursor)
  # starts from last - 1 s, so every real event after it is skipped until the wall clock passes
  # that ts. An instance started later also delivers that document and is poisoned the same way.
  # Meanwhile `delivered` (the dedupe Map) stops pruning at that entry, so it grows by one entry
  # per event for good.
  @edge @regression @P2
  Scenario: QA-MI2-3 A bus event dated in the future does not swallow every event after the next re-open
    Given a scratch bus collection "dev_events_qa_future" for this scenario
    And backend instance "C" starts with the bus collection "dev_events_qa_future"
    And backend instance "D" starts with the bus collection "dev_events_qa_future"
    And a signed-in client "watcher-c" is connected to instance "C" at latitude "-23.5505", longitude "-46.6333" watching techs "ReactJS"
    When a bus event dated one hour ahead, matching no socket, is written to "dev_events_qa_future"
    And I register on instance "D" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    Then client "watcher-c" should receive a "new-dev" event within 3 seconds
    When the tailing bus cursor of instance "C" is killed on the database
    And instance "C" has re-opened its bus cursor after the kill
    And I update my profile on instance "D" with techs "ReactJS", latitude "-23.5512" and longitude "-46.6331"
    Then the response status should be 200
    And client "watcher-c" should receive a "dev-updated" event within 3 seconds

  # QA-MI2-4. publish()/flush() call ensureCollection() once per flush, then insertMany into the
  # cached collection object. If the bus collection is dropped between the two (an operator drop,
  # which the bus header says it handles: "dropped and created again"), the insert implicitly
  # creates a NON-capped collection. Every instance's tailer then finds it not capped, logs
  # "Live event bus disabled" and runs local-only for good: recovery needs a manual drop and a
  # restart of every instance. The drop scenario in push-bus.feature only writes after the
  # tailers re-created the collection, so it misses this window.
  @edge @regression @P3
  Scenario: QA-MI2-4 A bus collection dropped while an instance publishes is created capped again
    Given a scratch bus collection "dev_events_qa_drop" for this scenario
    And backend instance "C" starts with the bus collection "dev_events_qa_drop"
    And backend instance "D" starts with the bus collection "dev_events_qa_drop"
    And a signed-in client "watcher-c" is connected to instance "C" at latitude "-23.5505", longitude "-46.6333" watching techs "ReactJS"
    And the server's warnings and errors are captured
    And the bus collection of instance "D" is dropped just before its next bus write
    When I register on instance "D" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    Then the response status should be 200
    And instance "D" has written its events to the bus
    And the bus collection "dev_events_qa_drop" should be capped within 3 seconds
    And the server should have logged 0 lines containing "Live event bus disabled"
    When I update my profile on instance "D" with techs "ReactJS", latitude "-23.5512" and longitude "-46.6331"
    Then client "watcher-c" should receive a "dev-updated" event within 6 seconds

  # QA-MI2-6. One warning per malformed bus document, per instance, with no rate limit: a burst of
  # junk documents (a foreign writer, a newer instance's unknown event during a rolling deploy)
  # floods every instance's log with one identical line each.
  @edge @regression @P3
  Scenario: QA-MI2-6 A burst of malformed bus documents does not flood the logs
    Given a scratch bus collection "dev_events_qa_flood" for this scenario
    And backend instance "C" starts with the bus collection "dev_events_qa_flood"
    And backend instance "D" starts with the bus collection "dev_events_qa_flood"
    And the server's warnings and errors are captured
    When 200 malformed bus documents are written to "dev_events_qa_flood"
    And 1500 ms pass
    Then the server should have logged at most 10 lines containing "Live event bus"
