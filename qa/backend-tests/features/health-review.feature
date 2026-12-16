@health @health-review
Feature: QA review of multi-instance PR5 (GET /healthz and GET /readyz)
  As QA reviewing feat/health-endpoints
  I want readiness to stop saying "ready" the moment an instance stops being ready
  So that a load balancer and an operator reading the log never see a ready instance that is draining or closing

  # Spec dev/docs/08-health-endpoint-spec.md, rule 6 (one warn line per change), rule 7 (after
  # beginDraining() GET /readyz is 503), AC-11. Reuses health.steps.js, push-bus.steps.js and
  # claim-guard.steps.js; new steps: health-review.steps.js. Unit-level twin:
  # unit/healthReview.test.js.

  # QA-H-1. services/health.js readiness() checks draining and the bus first, then awaits the
  # cached MongoDB ping (up to 1 s when the 2 s cache has expired), then answers and logs from the
  # snapshot it took before the await. A probe that is waiting for its ping when beginDraining() is
  # called (or the bus stops, as context.close() does) answers 200 after the instance stopped being
  # ready and logs "Readiness: ready" after "not ready (<check>)"; the next probe warns again.
  @edge @regression @P2
  Scenario Outline: A probe still waiting for its MongoDB ping when the instance stops being ready answers 503, and the log has one warn line (QA-H-1)
    Given the server's log lines are being recorded
    And backend instances "A" and "B" share the database, each with a MongoDB check I control
    When GET "/readyz" is called on instance "A"
    Then the response should be 200 with body '{"status":"ok"}'
    When 2100 ms pass
    And the MongoDB check of instance "A" takes 700 ms
    And a GET "/readyz" call on instance "A" is waiting for its MongoDB ping
    And <change>
    And GET "/readyz" is called on instance "A"
    Then the response should be 503 with body '{"error":"service is not ready","code":"not_ready","details":[]}'
    When the GET call that was waiting answers
    Then the response should be 503 with body '{"error":"service is not ready","code":"not_ready","details":[]}'
    And GET "/readyz" on instance "A" should answer 503 on every call for 300 ms
    And the readiness lines logged should be exactly:
      | level | text                                                    |
      | log   | Readiness: ready, GET /readyz answers 200               |
      | warn  | Readiness: not ready (<check>), GET /readyz answers 503 |

    Examples:
      | change                             | check           |
      | instance "A" begins draining       | draining        |
      | the push bus of instance "A" stops | bus_not_tailing |
