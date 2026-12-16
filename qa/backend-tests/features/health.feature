@health
Feature: Liveness and readiness endpoints for load balancers (multi-instance PR5)
  As a deployer running several backend instances behind a load balancer
  I want GET /healthz to tell whether the process answers, and GET /readyz whether it should get traffic now
  So that the load balancer stops sending requests to an instance that cannot serve them

  # Spec: dev/docs/08-health-endpoint-spec.md (decided 2026-12-16; dev/backend/src/services/health.js,
  # controllers/HealthController.js). Both routes are public, behind no rate limiter, and answer fixed
  # bodies with Cache-Control: no-store. Readiness needs, in this order: not draining, started
  # (the server listens), a push bus that has tailed since start and is not disabled or stopped, and
  # MongoDB reachable (connection open and an admin ping within 1 s; one ping in flight at most, its
  # result cached 2 s). The cause of a 503 goes to the log only.
  #
  # "A" is the scenario's own instance (hooks.js), "B" and "C" more instances (testApp.js
  # startTestInstance). "with a MongoDB check I control" builds A and B with createServer's `health`
  # seam: the steps set their connection state and steer their ping (while "answering" it is the real
  # admin ping on the shared connection), so no scenario stops the shared MongoMemoryServer. "checks a
  # MongoDB server of its own" points one instance's readiness check at a separate MongoMemoryServer.

  # --- AC-1, AC-2 -------------------------------------------------------------------------------

  @smoke @regression @P1
  Scenario: Liveness answers 200 with no credentials, even while the MongoDB check fails (AC-1)
    Given backend instances "A" and "B" share the database, each with a MongoDB check I control
    And the MongoDB check of instance "A" fails
    When GET "/healthz" is called on instance "A"
    Then the response should be 200 with body '{"status":"ok"}'
    And the response header "Cache-Control" should be "no-store"
    And the MongoDB check of instance "A" should have pinged 0 times
    When GET "/readyz" is called on instance "A"
    Then the response should be 503 with body '{"error":"service is not ready","code":"not_ready","details":[]}'

  @smoke @regression @P1
  Scenario: A started instance with a tailing bus and a reachable MongoDB is ready (AC-2)
    Given backend instances "A" and "B" share the database
    When GET "/readyz" is called on instance "A"
    Then the response should be 200 with body '{"status":"ok"}'
    And the response header "Cache-Control" should be "no-store"
    When GET "/readyz" is called on instance "B"
    Then the response should be 200 with body '{"status":"ok"}'

  # --- AC-3, AC-4 -------------------------------------------------------------------------------

  @regression @P1
  Scenario: An instance is not ready before it listens, and ready once its bus tails (AC-3)
    When GET "/readyz" is called on an app built with createApp only
    Then the response should be 503 with body '{"error":"service is not ready","code":"not_ready","details":[]}'
    And the response header "Cache-Control" should be "no-store"
    When GET "/readyz" is called on the scenario's instance before it listens
    Then the response should be 503 with body '{"error":"service is not ready","code":"not_ready","details":[]}'
    When GET "/healthz" is called on the scenario's instance before it listens
    Then the response should be 200 with body '{"status":"ok"}'
    When the scenario's instance starts listening as "A"
    And GET "/readyz" is called on instance "A"
    Then the response should be 200 with body '{"status":"ok"}'

  @regression @P1
  Scenario: A disabled bus (dev_events exists uncapped) makes the instance not ready (AC-4, decision 2)
    Given a collection "dev_events_health_uncapped" that is not capped holds 1 document
    And backend instances "A" and "B" share the database
    When backend instance "C" starts with the bus collection "dev_events_health_uncapped"
    Then instance "C" should run without the bus
    When GET "/readyz" is called on instance "C"
    Then the response should be 503 with body '{"error":"service is not ready","code":"not_ready","details":[]}'
    When GET "/healthz" is called on instance "C"
    Then the response should be 200 with body '{"status":"ok"}'
    When GET "/readyz" is called on instance "A"
    Then the response should be 200 with body '{"status":"ok"}'

  @regression @P1
  Scenario: A stopped bus makes the instance not ready (AC-4)
    Given backend instances "A" and "B" share the database
    When GET "/readyz" is called on instance "B"
    Then the response should be 200 with body '{"status":"ok"}'
    When the push bus of instance "B" stops
    And GET "/readyz" is called on instance "B"
    Then the response should be 503 with body '{"error":"service is not ready","code":"not_ready","details":[]}'
    When GET "/healthz" is called on instance "B"
    Then the response should be 200 with body '{"status":"ok"}'

  # The real bus keeps its state `tailing` while it re-opens a cursor, so this scenario shows the
  # end-to-end outcome (ready throughout, with no cursor open), not the start-up latch itself: it
  # would pass without the latch. The latch is proven in unit/health.test.js with a bus whose
  # state goes back to `starting` after it tailed.
  @regression @P1
  Scenario: Re-opening a dead bus cursor does not flip readiness (AC-4)
    Given backend instances "A" and "B" share the database
    And opening a bus cursor on instance "B" fails with a network error
    When the tailing bus cursor of instance "B" is killed on the database
    Then instance "B" should have no open bus cursor within 2 seconds
    And GET "/readyz" on instance "B" should answer 200 on every call for 1500 ms
    And instance "B" should have tried to open a bus cursor between 2 and 8 times
    When opening a bus cursor on instance "B" works again
    Then the database should have 1 tailing bus cursor of instance "B"
    And GET "/readyz" on instance "B" should answer 200 on every call for 300 ms

  # --- AC-5, AC-6 -------------------------------------------------------------------------------

  @edge @regression @P1
  Scenario Outline: A failing MongoDB check makes readiness 503 within about 1 s plus the cache window, and it recovers without a restart (AC-5)
    Given backend instances "A" and "B" share the database, each with a MongoDB check I control
    When GET "/readyz" is called on instance "A"
    Then the response should be 200 with body '{"status":"ok"}'
    Given <failure>
    Then GET "/readyz" on instance "A" should answer 503 within 4 seconds
    And the response should be 503 with body '{"error":"service is not ready","code":"not_ready","details":[]}'
    When GET "/healthz" is called on instance "A"
    Then the response should be 200 with body '{"status":"ok"}'
    When GET "/readyz" is called on instance "B"
    Then the response should be 200 with body '{"status":"ok"}'
    When the MongoDB check of instance "A" answers again
    Then GET "/readyz" on instance "A" should answer 200 within 6 seconds

    Examples:
      | failure                                            |
      | the MongoDB connection of instance "A" is not open |
      | the MongoDB check of instance "A" fails            |
      | the MongoDB check of instance "A" takes 1500 ms    |
      | the MongoDB check of instance "A" hangs            |

  @edge @regression @P1
  Scenario: A real MongoDB server that stops makes readiness 503, and its return makes it 200 again (AC-5)
    Given backend instance "M" checks a MongoDB server of its own
    When GET "/readyz" is called on instance "M"
    Then the response should be 200 with body '{"status":"ok"}'
    When that MongoDB server stops
    Then GET "/readyz" on instance "M" should answer 503 within 4 seconds
    When GET "/healthz" is called on instance "M"
    Then the response should be 200 with body '{"status":"ok"}'
    When that MongoDB server starts again
    Then GET "/readyz" on instance "M" should answer 200 within 30 seconds

  @edge @regression @P1
  Scenario: A real MongoDB server that stops answering makes readiness 503 after the 1 s ping timeout (AC-5)
    Given backend instance "M" checks a MongoDB server of its own
    When GET "/readyz" is called on instance "M"
    Then the response should be 200 with body '{"status":"ok"}'
    When 2100 ms pass
    And that MongoDB server is paused
    And GET "/readyz" is called on instance "M"
    Then the response should be 503 with body '{"error":"service is not ready","code":"not_ready","details":[]}'
    And the call should have taken at most 1500 ms
    And GET "/readyz" on instance "M" should answer 503 on every call for 2500 ms
    When that MongoDB server resumes
    Then GET "/readyz" on instance "M" should answer 200 within 10 seconds

  @edge @regression @P1
  Scenario: Concurrent probes share one ping, and probes within 2 s of its result send none (AC-6)
    Given backend instances "A" and "B" share the database, each with a MongoDB check I control
    And the MongoDB check of instance "A" takes 300 ms
    When 50 concurrent GET "/readyz" calls are made on instance "A"
    Then every one of them should answer 200
    And the MongoDB check of instance "A" should have pinged 1 time
    When GET "/readyz" is called on instance "A"
    Then the response should be 200 with body '{"status":"ok"}'
    And the MongoDB check of instance "A" should have pinged 1 time
    When 2100 ms pass
    And GET "/readyz" is called on instance "A"
    Then the MongoDB check of instance "A" should have pinged 2 times

  # --- AC-7, AC-8, AC-9 -------------------------------------------------------------------------

  @edge @regression @P1
  Scenario: Every cause answers the same 503 bytes, and no answer reveals anything about the deployment (AC-7)
    Given a collection "dev_events_health_uncapped" that is not capped holds 1 document
    And backend instances "A" and "B" share the database, each with a MongoDB check I control
    When GET "/healthz" is called on instance "A"
    And I keep the response as "live"
    And HEAD "/healthz" is called on instance "A"
    And I keep the response as "live, HEAD"
    And GET "/readyz" is called on instance "A"
    And I keep the response as "ready"
    And HEAD "/readyz" is called on instance "A"
    And I keep the response as "ready, HEAD"
    And instance "B" begins draining
    And GET "/readyz" is called on instance "B"
    And I keep the response as "draining"
    And the MongoDB check of instance "A" fails
    And 2100 ms pass
    And GET "/readyz" is called on instance "A"
    And I keep the response as "mongodb failing"
    And HEAD "/readyz" is called on instance "A"
    And I keep the response as "mongodb failing, HEAD"
    And GET "/healthz" is called on instance "A"
    And I keep the response as "live while mongodb fails"
    And backend instance "C" starts with the bus collection "dev_events_health_uncapped"
    And GET "/readyz" is called on instance "C"
    And I keep the response as "bus disabled"
    And GET "/readyz" is called on an app built with createApp only
    And I keep the response as "not started"
    Then the responses kept as "draining, mongodb failing, bus disabled, not started" should all be 503 with the same bytes, exactly '{"error":"service is not ready","code":"not_ready","details":[]}'
    And no kept response should reveal anything about the deployment

  @regression @P1
  Scenario: Exhausted rate limiters leave both routes alone (AC-8)
    Given the auth rate limit is 1 requests per window
    And the profile change rate limit is 1 requests per window
    And backend instances "A" and "B" share the database
    And I am signed in as "gaearon"
    When I start GitHub sign-in 2 times
    Then the response status should be 429
    When I call GET /auth/me without a token 2 times
    Then the response status should be 429
    When I update my profile 2 times with techs "Go"
    Then the response status should be 429
    And GET "/healthz" on instance "A" should answer 200 on every call for 300 ms
    And GET "/readyz" on instance "A" should answer 200 on every call for 300 ms
    And GET "/readyz" on instance "B" should answer 200 on every call for 300 ms

  @edge @regression @P2
  Scenario Outline: Other methods and paths get the JSON 404, not a health answer (AC-9)
    Given backend instances "A" and "B" share the database
    When <method> "<path>" is called on instance "A"
    Then the response should be 404 with body '{"error":"Not found","code":"not_found","details":[]}'
    And the response should have no "Cache-Control" header

    Examples:
      | method | path     |
      | POST   | /healthz |
      | POST   | /readyz  |
      | PUT    | /readyz  |
      | PATCH  | /readyz  |
      | PATCH  | /healthz |
      | DELETE | /healthz |
      | GET    | /health  |
      | GET    | /ready   |

  # Express routing is not strict and not case-sensitive, and ignores the query string, on every
  # route: these reach the health routes (as documented in the deploy guide, section 9).
  @edge @regression @P3
  Scenario Outline: A trailing slash, other letter case or a query string reaches the same health route
    Given backend instances "A" and "B" share the database
    When GET "<path>" is called on instance "A"
    Then the response should be 200 with body '{"status":"ok"}'
    And the response header "Cache-Control" should be "no-store"

    Examples:
      | path        |
      | /healthz/   |
      | /HEALTHZ    |
      | /healthz?x=1 |
      | /readyz/    |
      | /ReadyZ     |
      | /readyz?x=1 |

  # OPTIONS is the CORS preflight (app.js: cors() runs before every route), as for every path.
  @edge @regression @P3
  Scenario: OPTIONS on a health route is the CORS preflight, as on every route
    Given backend instances "A" and "B" share the database
    When OPTIONS "/readyz" is called on instance "A"
    Then the response should be 204 with no body
    And the response should have no "Cache-Control" header

  @regression @P2
  Scenario: HEAD mirrors GET's status with no body (AC-9)
    Given backend instances "A" and "B" share the database
    When HEAD "/healthz" is called on instance "A"
    Then the response should be 200 with no body
    And the response header "Cache-Control" should be "no-store"
    When HEAD "/readyz" is called on instance "A"
    Then the response should be 200 with no body
    When instance "A" begins draining
    And HEAD "/readyz" is called on instance "A"
    Then the response should be 503 with no body
    And the response header "Cache-Control" should be "no-store"
    When HEAD "/healthz" is called on instance "A"
    Then the response should be 200 with no body

  # Cache-Control: no-store (rule 5) would mean little if a conditional request got a 304: Express
  # adds a weak ETag to res.json/res.send answers and answers 304 to a matching If-None-Match (or "*").
  # The health routes send no ETag and are never 304.
  @edge @regression @P2
  Scenario Outline: A health answer carries no ETag and is never a 304, whatever If-None-Match says (rule 5)
    Given backend instances "A" and "B" share the database
    When GET "<path>" is called on instance "A" with If-None-Match '<tag>'
    Then the response should be 200 with body '{"status":"ok"}'
    And the response should have no "ETag" header
    And the response header "Cache-Control" should be "no-store"

    Examples:
      | path     | tag                                |
      | /healthz | W/"f-VaSQ4oDUiZblZNAEkkN+sX+q3Sg"  |
      | /healthz | *                                  |
      | /readyz  | W/"f-VaSQ4oDUiZblZNAEkkN+sX+q3Sg"  |
      | /readyz  | *                                  |

  @edge @regression @P2
  Scenario: A not-ready answer carries no ETag either (rule 5)
    Given backend instances "A" and "B" share the database
    When instance "A" begins draining
    And GET "/readyz" is called on instance "A"
    Then the response should be 503 with body '{"error":"service is not ready","code":"not_ready","details":[]}'
    And the response should have no "ETag" header
    When HEAD "/readyz" is called on instance "A"
    Then the response should be 503 with no body
    And the response should have no "ETag" header

  # --- AC-10, AC-11, AC-12, AC-13 ---------------------------------------------------------------

  @regression @P1
  Scenario: Draining makes readiness 503 for good while liveness stays 200 and requests are still served (AC-10)
    Given backend instances "A" and "B" share the database
    And I am signed in as "gaearon"
    When instance "A" begins draining
    And GET "/readyz" is called on instance "A"
    Then the response should be 503 with body '{"error":"service is not ready","code":"not_ready","details":[]}'
    When GET "/healthz" is called on instance "A"
    Then the response should be 200 with body '{"status":"ok"}'
    When instance "A" begins draining again
    Then GET "/readyz" on instance "A" should answer 503 on every call for 2500 ms
    When I request the list of all developers
    Then the response status should be 200

  @regression @P1
  Scenario: One warn line when readiness is lost, one line when it returns, none per probe (AC-11)
    Given the server's log lines are being recorded
    And backend instances "A" and "B" share the database, each with a MongoDB check I control
    Then GET "/readyz" on instance "A" should answer 200 on every call for 300 ms
    When the MongoDB check of instance "A" fails
    Then GET "/readyz" on instance "A" should answer 503 within 4 seconds
    And GET "/readyz" on instance "A" should answer 503 on every call for 2500 ms
    When the MongoDB check of instance "A" answers again
    Then GET "/readyz" on instance "A" should answer 200 within 6 seconds
    And GET "/readyz" on instance "A" should answer 200 on every call for 300 ms
    When instance "A" begins draining
    Then GET "/readyz" on instance "A" should answer 503 on every call for 300 ms
    And the readiness lines logged should be exactly:
      | level | text                                                                |
      | log   | Readiness: ready, GET /readyz answers 200                           |
      | warn  | Readiness: not ready (mongodb_unreachable), GET /readyz answers 503 |
      | log   | Readiness: ready, GET /readyz answers 200                           |
      | warn  | Readiness: not ready (draining), GET /readyz answers 503            |
    And no recorded log line should contain a connection string, an id or an error message

  @multi-instance @regression @P1
  Scenario: Each instance answers from its own context (AC-12)
    Given backend instances "A" and "B" share the database, each with a MongoDB check I control
    When the MongoDB check of instance "A" fails
    Then GET "/readyz" on instance "A" should answer 503 within 4 seconds
    And GET "/readyz" on instance "B" should answer 200 on every call for 300 ms
    When the MongoDB check of instance "A" answers again
    Then GET "/readyz" on instance "A" should answer 200 within 6 seconds
    When instance "A" begins draining
    Then GET "/readyz" on instance "A" should answer 503 on every call for 300 ms
    And GET "/readyz" on instance "B" should answer 200 on every call for 300 ms

  @smoke @regression @P1
  Scenario: The health routes are the only new public routes; every dev-facing surface still needs a token (AC-13)
    Given backend instances "A" and "B" share the database
    Then without a token, these calls on instance "A" should answer:
      | method | path                                                     | status |
      | GET    | /healthz                                                 | 200    |
      | GET    | /readyz                                                  | 200    |
      | GET    | /devs                                                    | 401    |
      | POST   | /devs                                                    | 401    |
      | GET    | /search?latitude=-23.55&longitude=-46.63&techs=ReactJS   | 401    |
      | GET    | /devs/me                                                 | 401    |
      | PUT    | /devs/me                                                 | 401    |
      | DELETE | /devs/me                                                 | 401    |
      | GET    | /auth/me                                                 | 401    |
    When client "anonymous" tries to connect via WebSocket without a session token at latitude "-23.5505", longitude "-46.6333" watching techs "ReactJS"
    Then client "anonymous" should be refused with code "token_missing"
