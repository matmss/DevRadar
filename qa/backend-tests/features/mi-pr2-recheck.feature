@multi-instance @push-bus @mi-pr2-recheck
Feature: QA re-check of multi-instance PR2 after the QA-MI2-1..6 fixes
  As QA re-checking feat/mi-pr2-push-bus at 518b314
  I want the new resume-point clamp, clock-back handling and dedupe cap to keep "no replay, no duplicates"
  So that a mongod restart or a burst of events never re-sends old live events to clients

  # Reuses multi-instance.steps.js, push-bus.steps.js, shared-auth.steps.js and
  # mi-pr2-review.steps.js. New steps: mi-pr2-recheck.steps.js. Every scenario runs on a scratch bus
  # collection (instances "C" and "D"), dropped after the scenario by push-bus.steps.js.

  Background:
    Given the developer database is empty
    And backend instances "A" and "B" share the database
    And I am signed in as "gaearon"

  # QA-MI2-7. The clamp (518b314) keeps a document's own ts out of the RESUME POINT, but the cursor
  # filter is still `ts > from`, and `from` is the start marker (or, after "the server clock went
  # back", a new marker). mongod stores any non-empty ts as written, and after mongod restarts with
  # its clock stepped back every event written before the restart carries a ts ahead of the new
  # clock. Such documents sit before the marker in the collection but match `ts > marker`, so:
  # (a) an instance that starts (or re-seeds after "clock went back") delivers them all: history
  #     replay, up to the whole stepped-back window (here emulated by events dated 30 min ahead);
  # (b) a running instance delivers such a document again on every re-open once it has left the
  #     10 s dedupe window (here: one event, delivered twice).
  @edge @regression @P2
  Scenario: QA-MI2-7a An instance started after a clock step back does not replay the events dated ahead of it
    Given a scratch bus collection "dev_events_qa_clockback" for this scenario
    And 3 bus events dated 30 minutes ahead at latitude "-23.5510", longitude "-46.6330" are written to "dev_events_qa_clockback"
    And the first bus cursor opened on "dev_events_qa_clockback" waits until released
    When backend instance "C" starts with the bus collection "dev_events_qa_clockback"
    And a signed-in client "watcher-c" is connected to instance "C" at latitude "-23.5505", longitude "-46.6333" watching techs "ReactJS"
    And the held bus cursor is released
    Then client "watcher-c" should have received nothing within 2 seconds

  @edge @regression @P2
  Scenario: QA-MI2-7b A bus event dated ahead is not delivered again by a later re-open
    Given a scratch bus collection "dev_events_qa_redeliver" for this scenario
    And backend instance "C" starts with the bus collection "dev_events_qa_redeliver"
    And backend instance "D" starts with the bus collection "dev_events_qa_redeliver"
    And a signed-in client "watcher-c" is connected to instance "C" at latitude "-23.5505", longitude "-46.6333" watching techs "ReactJS"
    When a bus event dated 30 minutes ahead at latitude "-23.5510", longitude "-46.6330" with payload _id "qa-future-event" is written to "dev_events_qa_redeliver"
    # leave the 10 s dedupe window: the resume point only advances with deliveries
    And 3700 ms pass
    And 3700 ms pass
    And 3700 ms pass
    And I register on instance "D" with techs "ReactJS", latitude "-23.5510" and longitude "-46.6330"
    And instance "D" has written its events to the bus
    And 1000 ms pass
    When the tailing bus cursor of instance "C" is killed on the database
    And instance "C" has re-opened its bus cursor after the kill
    And 1000 ms pass
    Then client "watcher-c" should have received at most 1 event whose payload _id is "qa-future-event"

  # QA-MI2-8. The re-open dedupe memory (518b314) is capped at DEDUPE_MAX = 20000 entries and
  # evicts the oldest. A re-open re-reads the last OVERLAP_SECONDS (5 s); with more than 20000
  # documents in that window the oldest re-read one was evicted, is delivered again, and its
  # remember() evicts the next one about to be re-read: a cascade. One document over the cap
  # (20001) re-delivers ALL 20001 after a re-open (QA probe: 19990 -> 0 duplicates, 20001 -> 20001).
  @edge @regression @P3
  Scenario: QA-MI2-8 A re-open after more than 20000 recent bus events does not deliver them all again
    Given a scratch bus collection "dev_events_qa_dedupe" that holds up to 30000 documents
    And backend instance "C" starts with the bus collection "dev_events_qa_dedupe"
    And instance "C" counts the bus events it receives
    When 20001 bus events matching no socket are written to "dev_events_qa_dedupe"
    Then instance "C" should have received 20001 bus events within 20 seconds
    When the tailing bus cursor of instance "C" is killed on the database
    And instance "C" has re-opened its bus cursor after the kill
    And 3000 ms pass
    Then instance "C" should have received no bus event twice
